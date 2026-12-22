'use strict';
// Xeris Gem Screener: polls the Xeris mainnet node, keeps its own price/volume history,
// scores "gems" and serves a small website + JSON API. No framework, one optional dependency (mongodb).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── Config (all optional) ───────────────────────────────────────────────────
const RPC = (process.env.XERIS_RPC || 'https://mainnetrpc.xerisweb.com').replace(/\/+$/, '');
const PORT = Number(process.env.PORT) || 3000;
const POLL_MS = Number(process.env.POLL_MS) || 45000;          // how often the node is read
const SNAP_MS = Number(process.env.SNAP_MS) || 5 * 60 * 1000;  // how often a history point is stored
const KEEP_MS = 7 * 24 * 3600 * 1000;                          // history kept for 7 days
const XRS_POOL = process.env.XERIS_XRS_POOL || 'xrs-xusdc-mainnet-v1';
const SITE_NAME = process.env.SITE_NAME || 'Xeris Gem Screener';
const BOT_URL = process.env.BOT_URL || 'https://t.me/XerisTradingBot';
const LP_ID_RE = /^[a-z0-9]{1,16}-[a-z0-9]{8,12}$/i;
const PLATFORM_FEE = 0.0077; // curve platform fee, used to estimate volume from accrued fees

// Gem Finder thresholds: tune here
const GEM = { min: 30, graduatingFrom: 70, newHours: 48, freshHours: 48, buyTrades1h: 5, buyVol1hXrs: 50 };

// ── State ───────────────────────────────────────────────────────────────────
const tokens = new Map(); // id -> record
let xrsUsd = 0;
let updatedAt = 0;
let db = null;
const athMem = new Map(); // id -> { usd, t, mc, mcT, dirty }
const slotInfo = { slot: null, msPerSlot: null, at: 0 };

// ── Helpers ─────────────────────────────────────────────────────────────────
async function getJson(url, timeout) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout || 12000);
  try {
    const r = await fetch(url, { signal: ac.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
}

async function runPool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++];
      try { await fn(item); } catch (e) { console.log('[poll] ' + item + ': ' + e.message); }
    }
  });
  await Promise.all(workers);
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const cleanImg = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]{4,500}$/.test(u)) ? u : null;
const cleanText = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);

// ── Reading the node ────────────────────────────────────────────────────────
async function listLaunchpadIds() {
  const ids = new Set();
  const seen = new Set();
  let after = null;
  for (let page = 0; page < 10; page++) {
    let j;
    try {
      j = await getJson(RPC + '/v2/contracts' + (after ? '?after=' + encodeURIComponent(after) : ''));
    } catch (e) {
      if (page === 0) throw e; // first page failing is a real error; later pages are best-effort
      break;
    }
    const list = Array.isArray(j.contracts) ? j.contracts : [];
    let fresh = 0;
    for (const c of list) {
      const cid = String(c && c.contract_id || '');
      if (!cid || seen.has(cid)) continue;
      seen.add(cid); fresh++;
      if (c.type === 'Launchpad' && c.is_active !== false && LP_ID_RE.test(cid)) ids.add(cid.toLowerCase());
    }
    if (!fresh || !j.next_after || j.next_after === after) break;
    after = j.next_after;
  }
  // belt and braces: launchpad tokens known to the token list
  try {
    const t = await getJson(RPC + '/tokens');
    for (const x of (t.tokens || t.data || [])) {
      const tid = String(x && x.token_id || '');
      if (tid.startsWith('lp_')) { const id = tid.slice(3).toLowerCase(); if (LP_ID_RE.test(id)) ids.add(id); }
    }
  } catch (e) { /* optional */ }
  return Array.from(ids);
}

async function updateXrsPrice() {
  const d = await getJson(RPC + '/contract/' + XRS_POOL);
  const sw = d && d.contract && d.contract.state && d.contract.state.Swap;
  if (!sw) throw new Error('xrs pool state missing');
  let xrsRaw, usdcRaw;
  if (sw.token_a === 'xrs_native') { xrsRaw = num(sw.reserve_a); usdcRaw = num(sw.reserve_b); }
  else if (sw.token_b === 'xrs_native') { xrsRaw = num(sw.reserve_b); usdcRaw = num(sw.reserve_a); }
  else throw new Error('xrs pool tokens unexpected');
  const xrs = xrsRaw / 1e9, usdc = usdcRaw / 1e6; // wXRS 9 decimals, xUSDC 6 decimals
  if (xrs > 0 && usdc > 0) xrsUsd = usdc / xrs;
}

// Current slot and average slot duration, from the latest blocks (slot + poh_timestamp in ms)
async function updateSlot() {
  const j = await getJson(RPC + '/v2/blocks?limit=20', 10000);
  const b = (j && (j.data || j.blocks)) || [];
  if (!b.length) return;
  const first = b[0], last = b[b.length - 1];
  slotInfo.slot = num(first.slot);
  slotInfo.at = Date.now();
  const ds = num(first.slot) - num(last.slot);
  const dt = num(first.poh_timestamp) - num(last.poh_timestamp);
  if (ds > 0 && dt > 0) slotInfo.msPerSlot = dt / ds;
}

function ageMs(createdSlot) {
  if (!slotInfo.slot || !slotInfo.msPerSlot || !createdSlot) return null;
  return Math.max(0, (slotInfo.slot - createdSlot) * slotInfo.msPerSlot + (Date.now() - slotInfo.at));
}

async function loadToken(id) {
  const d = await getJson(RPC + '/contract/' + id);
  const c = d && d.contract;
  if (!c || c.contract_type !== 'Launchpad' || !c.state || !c.state.Launchpad) return;
  const st = c.state.Launchpad;
  let sw = null;
  if (st.finalized && st.dex_pool_id) {
    try {
      const p = await getJson(RPC + '/contract/' + st.dex_pool_id);
      sw = (p && p.contract && p.contract.state && p.contract.state.Swap) || null;
    } catch (e) { /* pool not readable this round */ }
  }
  ingest(id, c, st, sw);
}

// ── Metrics ─────────────────────────────────────────────────────────────────
function ingest(id, c, st, sw) {
  const now = Date.now();
  const rec = tokens.get(id) || { id, hist: [], volAcc: 0, lastSnap: 0, last: null, gradAt: null };
  const total = num(st.total_supply), sale = num(st.sale_supply), remain = num(st.tokens_remaining);

  let mode, px, circ, resX = 0;
  if (st.finalized && sw) {
    mode = 'graduated';
    const tokIsA = sw.token_a === st.token_id;
    const rt = num(tokIsA ? sw.reserve_a : sw.reserve_b);
    resX = num(tokIsA ? sw.reserve_b : sw.reserve_a);
    if (!(rt > 0) || !(resX > 0)) return;
    px = resX / rt;                    // XRS per token (both 9 decimals)
    circ = Math.max(0, total - rt);
  } else {
    mode = st.finalized ? 'finished' : 'curve';
    px = (num(st.virtual_xrs_reserve) + num(st.xrs_collected)) / (num(st.virtual_token_reserve) + remain);
    circ = Math.max(0, sale - remain);
  }
  if (!Number.isFinite(px) || px <= 0) return;

  // volume estimate between two reads: accrued platform fees on the curve, reserve movement in a pool
  const prev = rec.last;
  if (prev && prev.mode === mode) {
    let dv = 0;
    if (mode === 'curve') {
      const df = num(st.xeris_fees_accrued) - prev.fee;
      const dx = Math.abs(num(st.xrs_collected) - prev.xc);
      dv = Math.max(df > 0 ? df / PLATFORM_FEE : 0, dx);
    } else if (mode === 'graduated') {
      dv = Math.abs(resX - prev.resX);
    }
    if (Number.isFinite(dv) && dv > 0) rec.volAcc += dv / 1e9;
  }
  if (prev && prev.mode === 'curve' && mode === 'graduated' && !rec.gradAt) rec.gradAt = now;

  rec.last = { mode, fee: num(st.xeris_fees_accrued), xc: num(st.xrs_collected), resX, tc: num(st.trade_count), px };
  rec.m = {
    px, circ, total, mode,
    sym: cleanText(st.symbol, 16), name: cleanText(st.name || st.symbol, 60),
    img: cleanImg(st.image_url), desc: cleanText(st.description, 500),
    creator: cleanText(st.creator, 60), created_slot: num(st.created_slot || c.created_slot),
    progress: mode === 'curve' ? Math.min(100, num(st.xrs_collected) / Math.max(1, num(st.target_liquidity_xrs)) * 100) : 100,
    collected: num(st.xrs_collected) / 1e9, target: num(st.target_liquidity_xrs) / 1e9,
    vesting: !!st.vesting_enabled, vestMax: num(st.vesting_max_sell_pct),
    pool: st.dex_pool_id ? cleanText(st.dex_pool_id, 80) : null,
    liq: mode === 'graduated' ? resX / 1e9 * 2 : num(st.xrs_collected) / 1e9, // XRS value locked
    sale, dexLiq: num(st.dex_liquidity_supply), tokenId: cleanText(st.token_id, 80),
    crBps: num(st.creator_reward_bps), crAccrued: num(st.creator_rewards_accrued),
    mcCirc: mode === 'graduated' ? total : circ, // supply used for market cap: sold on the curve, total on the DEX
    vt: num(st.virtual_token_reserve),
    curveK: mode === 'graduated' ? 0 : (num(st.virtual_xrs_reserve) + num(st.xrs_collected)) * (num(st.virtual_token_reserve) + remain),
  };
  tokens.set(id, rec);

  // dense price points for candle charts: one per poll, kept 7 days
  rec.pts = rec.pts || [];
  if (xrsUsd > 0) {
    rec.pts.push([now, px * xrsUsd, rec.last.tc, rec.m.mcCirc]);
    const c24 = now - KEEP_MS;
    while (rec.pts.length && rec.pts[0][0] < c24) rec.pts.shift();
  }

  if (xrsUsd > 0) {
    const usdNow = px * xrsUsd, mcNow = rec.m.mcCirc / 1e9 * usdNow;
    const a = athMem.get(id) || { usd: 0, t: 0, mc: 0, mcT: 0, dirty: false };
    if (usdNow > a.usd) { a.usd = usdNow; a.t = now; a.dirty = true; }
    if (mcNow > a.mc) { a.mc = mcNow; a.mcT = now; a.dirty = true; }
    athMem.set(id, a);
    if (a.dirty && db && now - (a.saved || 0) >= 60000) {
      a.dirty = false; a.saved = now;
      db.collection('ath').updateOne({ _id: id }, { $set: { usd: a.usd, t: a.t, mc: a.mc, mcT: a.mcT } }, { upsert: true }).catch((e) => console.log('[db] ath save failed: ' + e.message));
    }
  }

  if (xrsUsd > 0 && now - rec.lastSnap >= SNAP_MS) {
    const snap = { id, t: now, px, usd: px * xrsUsd, mc: total / 1e9 * px * xrsUsd, tc: rec.last.tc, vol: rec.volAcc, st: mode, circ: rec.m.mcCirc };
    rec.hist.push(snap);
    rec.volAcc = 0;
    rec.lastSnap = now;
    const cut = now - KEEP_MS;
    while (rec.hist.length && rec.hist[0].t < cut) rec.hist.shift();
    if (db) db.collection('snaps').insertOne(Object.assign({ d: new Date(now) }, snap)).catch((e) => console.log('[db] save failed: ' + e.message));
  }
}

function windowChange(rec, ms, now, curUsd) {
  const h = rec.hist;
  if (!h.length || !(curUsd > 0)) return null;
  const cut = now - ms;
  let ref = null;
  for (let i = 0; i < h.length; i++) if (h[i].t >= cut) { ref = h[i]; break; }
  if (!ref) ref = h[h.length - 1];
  if (!(ref.usd > 0) || now - ref.t < 120000) return null;
  return { pct: (curUsd / ref.usd - 1) * 100, tc: ref.tc };
}

function volSince(rec, from) {
  let v = rec.volAcc;
  for (const p of rec.hist) if (p.t >= from) v += p.vol || 0;
  return v;
}

function scoreGem(t, rec, newest, now, v1) {
  const reasons = [];
  let score = 0;
  if (t.status === 'curve' && t.progress >= GEM.graduatingFrom) {
    score += 30 + Math.min(20, Math.round(t.progress - GEM.graduatingFrom));
    reasons.push('graduating');
  }
  const isNew = t.age_h != null ? t.age_h <= GEM.newHours : newest.has(t.id);
  if (isNew) { score += 20; reasons.push('new'); }
  const active = (t.trades1h != null && t.trades1h >= GEM.buyTrades1h) || v1 >= GEM.buyVol1hXrs;
  if (active && !(t.chg1h != null && t.chg1h < -10)) { score += 25; reasons.push('buying'); }
  if (rec.gradAt && now - rec.gradAt <= GEM.freshHours * 3600e3) { score += 25; reasons.push('fresh'); }
  return { score, reasons };
}


// ── Token socials (website / X / Telegram) ─────────────────────────────────
// Links come from (1) links found in the token description, (2) admin-approved overrides.
// Anyone can suggest links, but nothing is shown until the admin approves it.
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const socials = new Map();    // id -> { website, x, telegram }
const pendingSoc = new Map(); // id -> { id, website, x, telegram, t }
const SOC_KINDS = ['website', 'x', 'telegram'];
const X_HOSTS = ['x.com', 'twitter.com', 'mobile.twitter.com'];
const TG_HOSTS = ['t.me', 'telegram.me'];

function cleanLink(kind, raw) {
  if (raw == null) return null;
  let v = String(raw).trim();
  if (!v || v.length > 200) return null;
  if (kind === 'x' || kind === 'telegram') {
    const handle = v.replace(/^@/, '');
    if (/^[A-Za-z0-9_]{3,32}$/.test(handle)) v = (kind === 'x' ? 'https://x.com/' : 'https://t.me/') + handle;
  }
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
  let u;
  try { u = new URL(v); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  u.protocol = 'https:';
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (!/^[a-z0-9.-]+\.[a-z0-9-]{2,}$/.test(host)) return null;
  if (kind === 'x' && !X_HOSTS.includes(host)) return null;
  if (kind === 'telegram' && !TG_HOSTS.includes(host)) return null;
  if (kind === 'website' && (X_HOSTS.includes(host) || TG_HOSTS.includes(host))) return null;
  return u.href.length <= 200 ? u.href : null;
}

function linksFromDesc(desc) {
  const out = {};
  if (!desc) return out;
  const urls = String(desc).match(/https?:\/\/[^\s<>"')]+|(?:x\.com|twitter\.com|t\.me)\/[^\s<>"')]+/gi) || [];
  for (const u of urls.slice(0, 10)) {
    for (const k of ['x', 'telegram', 'website']) {
      if (out[k]) continue;
      const c = cleanLink(k, u);
      if (c) { out[k] = c; break; }
    }
  }
  return out;
}

function linksFor(rec) {
  if (!rec.m._al) rec.m._al = linksFromDesc(rec.m.desc);
  return Object.assign({}, rec.m._al, socials.get(rec.id) || {});
}

async function dbSaveSocial(id) {
  if (!db) return;
  try {
    const v = socials.get(id);
    if (v && Object.keys(v).length) await db.collection('socials').updateOne({ id }, { $set: Object.assign({ id }, v, { u: Date.now() }) }, { upsert: true });
    else await db.collection('socials').deleteOne({ id });
  } catch (e) { console.log('[db] social save: ' + e.message); }
}
async function dbSavePending(id) {
  if (!db) return;
  try {
    const v = pendingSoc.get(id);
    if (v) await db.collection('social_requests').updateOne({ id }, { $set: v }, { upsert: true });
    else await db.collection('social_requests').deleteOne({ id });
  } catch (e) { console.log('[db] pending save: ' + e.message); }
}

function view(rec, newest) {
  const m = rec.m, now = Date.now();
  const usd = m.px * xrsUsd;
  const c1 = windowChange(rec, 3600e3, now, usd);
  const c6 = windowChange(rec, 6 * 3600e3, now, usd);
  const c24 = windowChange(rec, 24 * 3600e3, now, usd);
  const age = ageMs(m.created_slot);
  const v24x = volSince(rec, now - 86400e3);
  const out = {
    id: rec.id, sym: m.sym, name: m.name, img: m.img, status: rec.last.mode,
    price_xrs: m.px, price_usd: usd,
    // Same as Xeris: on the bonding curve market cap = tokens sold x price; on the DEX = total supply x price.
    mcap: (m.mode === 'graduated' ? m.total : m.circ) / 1e9 * m.px * xrsUsd, fdv: m.total / 1e9 * m.px * xrsUsd,
    vol24: v24x * xrsUsd, vol24_xrs: v24x,
    chg1h: c1 ? c1.pct : null, chg6h: c6 ? c6.pct : null, chg24h: c24 ? c24.pct : null,
    age_h: age == null ? null : age / 3600e3,
    progress: m.progress, trades: rec.last.tc,
    trades1h: c1 ? Math.max(0, rec.last.tc - c1.tc) : null,
    created_slot: m.created_slot, vesting: m.vesting, liq: m.liq * xrsUsd,
    links: linksFor(rec),
  };
  out.gem = scoreGem(out, rec, newest, now, volSince(rec, now - 3600e3));
  return out;
}

function newestSet() {
  const arr = Array.from(tokens.values()).filter((r) => r.m).sort((a, b) => b.m.created_slot - a.m.created_slot);
  return new Set(arr.slice(0, 6).map((r) => r.id));
}

function listView() {
  const newest = newestSet();
  return Array.from(tokens.values()).filter((r) => r.m && r.last).map((r) => view(r, newest));
}

const TFS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '1h': 3600e3, '4h': 4 * 3600e3, '1d': 86400e3 };
const MAX_CANDLES = 120;

// Recorded price points as [t, usd, trades, circulating supply]. Older points were saved without the supply:
// on the DEX that is the total supply; on the curve it is worked out from the price, since the curve is a
// constant-product pool (so these older market cap points are an estimate).
function circAt(rec, usd, circ) {
  if (typeof circ === 'number' && circ > 0) return circ;
  const m = rec.m;
  if (m.mode === 'graduated' || !(m.curveK > 0) || !(xrsUsd > 0) || !(usd > 0)) return m.mcCirc;
  const y = Math.sqrt(m.curveK / (usd / xrsUsd));
  const sold = m.sale - (y - m.vt);
  return Number.isFinite(sold) ? Math.min(m.sale, Math.max(0, sold)) : m.mcCirc;
}
function series(rec) {
  const pts = rec.pts || [];
  const firstPt = pts.length ? pts[0][0] : Infinity;
  const src = [];
  for (const p of rec.hist) if (p.t < firstPt && p.usd > 0) src.push([p.t, p.usd, p.tc, circAt(rec, p.usd, p.circ)]);
  for (const p of pts) if (p[1] > 0) src.push([p[0], p[1], p[2], circAt(rec, p[1], p[3])]);
  return src;
}

// OHLC candles from recorded prices (or market caps). Volume = number of trades in the bucket.
function buildCandles(rec, tf, mc) {
  const step = TFS[tf];
  const src = series(rec).map((p) => [p[0], mc ? p[1] * p[3] / 1e9 : p[1], p[2]]);
  if (!src.length) return [];
  const map = new Map();
  let prevTc = src[0][2];
  for (const [t, usd, tc] of src) {
    const k = Math.floor(t / step) * step;
    let c = map.get(k);
    if (!c) { c = { t: k, o: usd, h: usd, l: usd, c: usd, v: 0 }; map.set(k, c); }
    if (usd > c.h) c.h = usd;
    if (usd < c.l) c.l = usd;
    c.c = usd;
    if (typeof tc === 'number' && typeof prevTc === 'number' && tc > prevTc) c.v += tc - prevTc;
    if (typeof tc === 'number') prevTc = tc;
  }
  const keys = Array.from(map.keys()).sort((x, y) => x - y);
  const out = [];
  let last = null;
  const end = Math.floor(Date.now() / step) * step;
  for (let k = keys[0]; k <= end; k += step) {
    const c = map.get(k);
    if (c) { out.push([c.t, c.o, c.h, c.l, c.c, c.v]); last = c.c; }
    else if (last != null) out.push([k, last, last, last, last, 0]); // flat candle when nothing was recorded
  }
  return out.slice(-MAX_CANDLES);
}

// All-time high from everything recorded (kept in the database too), and how far below it the token is now.
function athOf(rec) {
  const m = rec.m;
  const cur = m.px * xrsUsd, curMc = m.mcCirc / 1e9 * cur;
  const a = Object.assign({ usd: 0, t: 0, mc: 0, mcT: 0 }, athMem.get(rec.id));
  for (const p of series(rec)) {
    if (p[1] > a.usd) { a.usd = p[1]; a.t = p[0]; }
    const mc = p[1] * p[3] / 1e9;
    if (mc > a.mc) { a.mc = mc; a.mcT = p[0]; }
  }
  if (cur > a.usd) { a.usd = cur; a.t = Date.now(); }
  if (curMc > a.mc) { a.mc = curMc; a.mcT = Date.now(); }
  if (!(a.usd > 0)) return null;
  return {
    price: a.usd, t: a.t, mcap: a.mc, mcap_t: a.mcT,
    down_pct: (cur / a.usd - 1) * 100,
    down_mc_pct: a.mc > 0 ? (curMc / a.mc - 1) * 100 : null,
  };
}

// Dev (creator wallet) balances, read from the node and cached for a minute.
const devCache = new Map();
const ADDR_RE = /^[A-Za-z0-9]{32,50}$/;
async function devBalances(creator) {
  if (!ADDR_RE.test(creator)) return null;
  const hit = devCache.get(creator);
  if (hit && Date.now() - hit.t < 60000) return hit.map;
  let map = null;
  try {
    const j = await getJson(RPC + '/token/accounts/' + creator, 8000);
    const arr = Array.isArray(j) ? j : (j && (j.accounts || j.token_accounts || j.tokens || j.data)) || [];
    map = new Map();
    for (const a of Array.isArray(arr) ? arr : []) {
      const id = a && (a.token_id || a.mint || a.token || a.id);
      const bal = a && (a.balance != null ? a.balance : a.amount != null ? a.amount : a.raw_balance);
      if (typeof id === 'string' && bal != null && Number.isFinite(Number(bal))) map.set(id, Number(bal));
    }
  } catch (e) { map = null; }
  if (devCache.size > 200) devCache.clear();
  devCache.set(creator, { t: Date.now(), map });
  return map;
}

function otherLaunches(rec) {
  const out = [];
  for (const r of tokens.values()) {
    if (r === rec || !r.m || !r.last || r.m.creator !== rec.m.creator) continue;
    out.push({ id: r.id, sym: r.m.sym, name: r.m.name, status: r.last.mode });
  }
  return out.slice(0, 12);
}

async function detailView(id, tfKey) {
  const rec = tokens.get(id);
  if (!rec || !rec.m) return null;
  const tf = TFS[tfKey] ? tfKey : '5m';
  const v = view(rec, newestSet());
  const m = rec.m;
  const age = ageMs(m.created_slot);
  const bal = await devBalances(m.creator);
  let devHold = null;
  if (bal && m.tokenId) {
    const raw = bal.get(m.tokenId) || 0;
    devHold = { amount: raw / 1e9, pct: m.total > 0 ? raw / m.total * 100 : 0 };
  }
  const other = Math.max(0, m.total - m.sale - m.dexLiq);
  const info = {
    created_ms: age == null ? null : Date.now() - age,
    creator: m.creator, token_id: m.tokenId || null,
    supply: m.total / 1e9, sale: m.sale / 1e9, dex: m.dexLiq / 1e9, other: other / 1e9,
    reward_pct: m.crBps / 100, reward_earned: m.crAccrued / 1e9,
    launchpad: 'Xeris Launchpad',
    exchange: m.mode === 'graduated' ? 'Xeris DEX' : 'Bonding curve',
    pair: m.mode === 'graduated' && m.pool ? { name: m.sym + ' / XRS', pool: m.pool } : null,
    dev_hold: devHold,
    other_launches: otherLaunches(rec),
  };
  return Object.assign(v, {
    desc: m.desc, creator: m.creator, collected: m.collected, target: m.target,
    vest_max_sell_pct: m.vestMax, pool: m.pool,
    tf, candles: buildCandles(rec, tf, false), mc_candles: buildCandles(rec, tf, true),
    since: (() => { const x = Math.min(rec.pts && rec.pts.length ? rec.pts[0][0] : Infinity, rec.hist[0] ? rec.hist[0].t : Infinity); return Number.isFinite(x) ? x : null; })(),
    mc_est: m.mode !== 'graduated',
    ath: athOf(rec),
    info,
  });
}

// ── Polling loop ────────────────────────────────────────────────────────────
async function poll() {
  try {
    try { await updateXrsPrice(); } catch (e) { console.log('[poll] xrs price: ' + e.message); }
    try { await updateSlot(); } catch (e) { console.log('[poll] slot: ' + e.message); }
    const ids = await listLaunchpadIds();
    await runPool(ids, 8, loadToken);
    updatedAt = Date.now();
    console.log('[poll] ok, tokens: ' + tokens.size + ', xrsUsd: ' + xrsUsd.toFixed(6));
  } catch (e) {
    console.log('[poll] failed: ' + e.message);
  }
}

async function loop() { await poll(); setTimeout(loop, POLL_MS); }

// ── Optional MongoDB history ────────────────────────────────────────────────
async function initDb() {
  if (!process.env.MONGO_URL) { console.log('[db] MONGO_URL not set: history kept in memory only'); return; }
  try {
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(process.env.MONGO_URL, { serverSelectionTimeoutMS: 10000 });
    await client.connect();
    db = client.db(process.env.MONGO_DB || 'xerisgems');
    await db.collection('snaps').createIndex({ d: 1 }, { expireAfterSeconds: Math.floor(KEEP_MS / 1000) });
    await db.collection('snaps').createIndex({ id: 1, t: 1 });
    const docs = await db.collection('snaps').find({ t: { $gte: Date.now() - KEEP_MS } }).sort({ t: 1 }).toArray();
    for (const d of docs) {
      const rec = tokens.get(d.id) || { id: d.id, hist: [], volAcc: 0, lastSnap: 0, last: null, gradAt: null };
      const prevSt = rec.hist.length ? rec.hist[rec.hist.length - 1].st : null;
      if (prevSt === 'curve' && d.st === 'graduated' && !rec.gradAt) rec.gradAt = d.t;
      rec.hist.push({ id: d.id, t: d.t, px: d.px, usd: d.usd, mc: d.mc, tc: d.tc, vol: d.vol, st: d.st, circ: d.circ });
      rec.lastSnap = d.t;
      tokens.set(d.id, rec);
    }
    try {
      for (const d of await db.collection('ath').find({}).toArray()) {
        if (d && typeof d._id === 'string' && d.usd > 0) athMem.set(d._id, { usd: Number(d.usd) || 0, t: Number(d.t) || 0, mc: Number(d.mc) || 0, mcT: Number(d.mcT) || 0, dirty: false, saved: Date.now() });
      }
    } catch (e) { console.log('[db] ath load: ' + e.message); }
    try {
      for (const d of await db.collection('socials').find({}).toArray()) {
        const v = {};
        for (const k of SOC_KINDS) { const c = cleanLink(k, d[k]); if (c) v[k] = c; }
        if (/^[a-z0-9]+-[a-z0-9]+$/i.test(String(d.id))) socials.set(String(d.id).toLowerCase(), v);
      }
      for (const d of await db.collection('social_requests').find({}).limit(500).toArray()) {
        const v = { id: String(d.id).toLowerCase(), t: Number(d.t) || Date.now() };
        for (const k of SOC_KINDS) { const c = cleanLink(k, d[k]); if (c) v[k] = c; }
        pendingSoc.set(v.id, v);
      }
    } catch (e) { console.log('[db] socials load: ' + e.message); }
    console.log('[db] connected, restored ' + docs.length + ' history points, ' + socials.size + ' social entries');
  } catch (e) {
    db = null;
    console.log('[db] unavailable, using memory only: ' + e.message);
  }
}

// ── HTTP server ─────────────────────────────────────────────────────────────
const PUB = path.join(__dirname, 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/admin': ['admin.html', 'text/html; charset=utf-8'],
  '/admin.js': ['admin.js', 'application/javascript; charset=utf-8'],
  '/logo.png': ['logo.png', 'image/png'],
  '/favicon.png': ['favicon.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
};
const files = {};
for (const k of Object.keys(STATIC)) {
  try { files[k] = fs.readFileSync(path.join(PUB, STATIC[k][0])); } catch (e) { console.log('[static] missing ' + STATIC[k][0]); }
}

const SEC = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const e = hits.get(ip) || { n: 0, t: now };
  if (now - e.t > 60000) { e.n = 0; e.t = now; }
  e.n++; hits.set(ip, e);
  return e.n > 120;
}
setInterval(() => { const now = Date.now(); for (const [k, e] of hits) if (now - e.t > 120000) hits.delete(k); }, 60000).unref();

function sendJson(res, code, obj, noStore) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': noStore ? 'no-store' : 'public, max-age=10' }, SEC));
  res.end(body);
}


function getIp(req) { return ((req.headers['x-forwarded-for'] || '').split(',')[0] || '').trim() || req.socket.remoteAddress || '?'; }

function readJson(req, res, max, cb) {
  let n = 0, done = false;
  const chunks = [];
  req.on('data', (c) => {
    if (done) return;
    n += c.length;
    if (n > max) { done = true; sendJson(res, 413, { error: 'too large' }, true); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    if (done) return; done = true;
    let o;
    try { o = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (e) { return sendJson(res, 400, { error: 'bad json' }, true); }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return sendJson(res, 400, { error: 'bad json' }, true);
    cb(o);
  });
  req.on('error', () => { done = true; });
}

const submitHits = new Map(); // ip -> [timestamps]
const adminFails = new Map(); // ip -> [timestamps]
function recent(map, ip, windowMs) {
  const now = Date.now();
  const arr = (map.get(ip) || []).filter((t) => now - t < windowMs);
  map.set(ip, arr);
  return arr;
}
setInterval(() => { for (const m of [submitHits, adminFails]) for (const [k, a] of m) if (!a.some((t) => Date.now() - t < 3600e3)) m.delete(k); }, 600e3).unref();

function isAdmin(req) {
  if (!ADMIN_KEY) return false;
  const given = String(req.headers['x-admin-key'] || '');
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(ADMIN_KEY).digest();
  return crypto.timingSafeEqual(a, b);
}

function pickLinks(body, strict) {
  const out = {};
  for (const k of SOC_KINDS) {
    const raw = body[k];
    if (raw == null || String(raw).trim() === '') continue;
    const c = cleanLink(k, raw);
    if (!c) return { error: 'Invalid ' + (k === 'x' ? 'X' : k === 'telegram' ? 'Telegram' : 'website') + ' link' };
    out[k] = c;
  }
  return { links: out };
}

function tokenInfo(id) {
  const rec = tokens.get(id);
  return rec && rec.m ? { id, sym: rec.m.sym, name: rec.m.name, creator: rec.m.creator, links: linksFor(rec) } : { id, sym: '?', name: '', creator: '', links: {} };
}

function handlePost(req, res, p) {
  const ip = getIp(req);
  if (limited(ip)) return sendJson(res, 429, { error: 'rate limited' }, true);
  const ct = String(req.headers['content-type'] || '');
  if (!ct.toLowerCase().startsWith('application/json')) return sendJson(res, 415, { error: 'json only' }, true);

  if (p === '/api/socials/submit') {
    if (recent(submitHits, ip, 3600e3).length >= 6) return sendJson(res, 429, { error: 'Too many submissions. Try again later.' }, true);
    return readJson(req, res, 2048, (b) => {
      const id = String(b.id || '').toLowerCase();
      if (!LP_ID_RE.test(id) || !tokens.get(id) || !tokens.get(id).m) return sendJson(res, 404, { error: 'Unknown token' }, true);
      const r = pickLinks(b);
      if (r.error) return sendJson(res, 400, { error: r.error }, true);
      if (!Object.keys(r.links).length) return sendJson(res, 400, { error: 'Add at least one link' }, true);
      if (pendingSoc.size >= 300 && !pendingSoc.has(id)) return sendJson(res, 503, { error: 'Review queue is full. Try later.' }, true);
      submitHits.get(ip).push(Date.now());
      const entry = Object.assign({ id, t: Date.now() }, r.links);
      pendingSoc.set(id, entry);
      dbSavePending(id);
      return sendJson(res, 200, { ok: true }, true);
    });
  }

  // admin routes
  if (!ADMIN_KEY) return sendJson(res, 404, { error: 'not found' }, true);
  if (recent(adminFails, ip, 600e3).length >= 10) return sendJson(res, 429, { error: 'Too many attempts' }, true);
  if (!isAdmin(req)) { adminFails.get(ip).push(Date.now()); return sendJson(res, 401, { error: 'Wrong key' }, true); }

  if (p === '/api/admin/list') {
    return readJson(req, res, 512, () => {
      const pending = Array.from(pendingSoc.values()).sort((a, b) => b.t - a.t).map((e) => Object.assign(tokenInfo(e.id), { proposed: { website: e.website, x: e.x, telegram: e.telegram }, t: e.t }));
      const list = Array.from(tokens.values()).filter((r) => r.m).sort((a, b) => b.m.created_slot - a.m.created_slot).map((r) => Object.assign(tokenInfo(r.id), { override: socials.get(r.id) || null }));
      return sendJson(res, 200, { pending, tokens: list }, true);
    });
  }
  if (p === '/api/admin/set' || p === '/api/admin/approve' || p === '/api/admin/reject') {
    return readJson(req, res, 2048, (b) => {
      const id = String(b.id || '').toLowerCase();
      if (!LP_ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' }, true);
      if (p === '/api/admin/reject') { pendingSoc.delete(id); dbSavePending(id); return sendJson(res, 200, { ok: true }, true); }
      if (p === '/api/admin/approve') {
        const e = pendingSoc.get(id);
        if (!e) return sendJson(res, 404, { error: 'nothing pending' }, true);
        const cur = Object.assign({}, socials.get(id) || {});
        for (const k of SOC_KINDS) if (e[k]) cur[k] = e[k];
        socials.set(id, cur); pendingSoc.delete(id);
        dbSaveSocial(id); dbSavePending(id);
        return sendJson(res, 200, { ok: true, links: cur }, true);
      }
      const r = pickLinks(b);
      if (r.error) return sendJson(res, 400, { error: r.error }, true);
      if (Object.keys(r.links).length) socials.set(id, r.links); else socials.delete(id);
      dbSaveSocial(id);
      return sendJson(res, 200, { ok: true, links: r.links }, true);
    });
  }
  return sendJson(res, 404, { error: 'not found' }, true);
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400); return res.end(); }
  const p = url.pathname;
  if (req.method === 'POST' && (p === '/api/socials/submit' || p.startsWith('/api/admin/'))) return handlePost(req, res, p);
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, SEC); return res.end(); }

  if (p === '/healthz') return sendJson(res, 200, { ok: true, tokens: tokens.size, updated: updatedAt });

  if (p.startsWith('/api/')) {
    const ip = ((req.headers['x-forwarded-for'] || '').split(',')[0] || '').trim() || req.socket.remoteAddress || '?';
    if (limited(ip)) return sendJson(res, 429, { error: 'rate limited' });
    if (p === '/api/tokens') {
      return sendJson(res, 200, { ready: updatedAt > 0, updated: updatedAt, site: SITE_NAME, bot: BOT_URL, xrsUsd, tokens: listView() });
    }
    if (p.startsWith('/api/token/')) {
      const id = decodeURIComponent(p.slice('/api/token/'.length)).toLowerCase();
      if (!LP_ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });
      detailView(id, url.searchParams.get('tf'))
        .then((d) => (d ? sendJson(res, 200, d) : sendJson(res, 404, { error: 'not found' })))
        .catch(() => sendJson(res, 500, { error: 'failed' }));
      return;
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  const f = STATIC[p];
  if (f && files[p]) {
    res.writeHead(200, Object.assign({ 'Content-Type': f[1], 'Cache-Control': 'public, max-age=300' }, SEC));
    return res.end(files[p]);
  }
  res.writeHead(404, SEC);
  res.end('Not found');
});

process.on('unhandledRejection', (e) => console.log('[unhandled] ' + (e && e.message)));

(async () => {
  server.listen(PORT, () => console.log('[server] listening on ' + PORT));
  await initDb();
  loop();
})();
