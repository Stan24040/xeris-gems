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
const buybot = require('./buybot');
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
const overrides = new Map(); // id -> { name, sym, desc, img } set from the admin page
const slotInfo = { slot: null, msPerSlot: null, at: 0 };

// ── Helpers ─────────────────────────────────────────────────────────────────
async function getJson(url, timeout, headers) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout || 12000);
  try {
    const r = await fetch(url, headers ? { signal: ac.signal, headers } : { signal: ac.signal });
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
const cleanImg = (u) => (typeof u === 'string' && (/^https:\/\/[^\s"'<>]{4,500}$/.test(u) || /^\/img\/[a-z0-9_-]{3,100}-(?:banner|logo)-\d{10,14}$/i.test(u))) ? u : null;
// Pictures uploaded from the admin page (already resized in the browser). key -> { ct, buf }
const uploads = new Map();
function imgType(b) {
  if (b.length > 12 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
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
  if (xrs > 0 && usdc > 0) { xrsUsd = usdc / xrs; recordXrs(xrs, usdc); }
}

// ── XRS coin page: its own price history, ATH, pool liquidity/volume and (if the node exposes it) supply ──
const xrsRec = { pts: [], hist: [], volCum: 0, prevUsdc: 0, lastSnap: 0, pool: null };
// Fallback only: Xeris is 700M total (200M genesis + 500M mined over 100 years). The node's /market/supply overrides these.
const XRS_SUPPLY_ENV = Number(process.env.XRS_SUPPLY) || 700e6;
const XRS_CIRC_ENV = Number(process.env.XRS_CIRCULATING) || 200e6;
const xrsSupply = { total: XRS_SUPPLY_ENV, circ: Math.min(XRS_CIRC_ENV, XRS_SUPPLY_ENV), t: 0, src: 'configured' };

function recordXrs(xrsAmt, usdc) {
  const now = Date.now();
  if (xrsRec.prevUsdc > 0) xrsRec.volCum += Math.abs(usdc - xrsRec.prevUsdc); // volume estimate from pool reserve movement
  xrsRec.prevUsdc = usdc;
  xrsRec.pool = { xrs: xrsAmt, usdc, id: XRS_POOL };
  xrsRec.pts.push([now, xrsUsd, xrsRec.volCum]);
  const cut = now - KEEP_MS;
  while (xrsRec.pts.length && xrsRec.pts[0][0] < cut) xrsRec.pts.shift();
  const a = athMem.get('xrs') || { usd: 0, t: 0, mc: 0, mcT: 0, dirty: false };
  if (xrsUsd > a.usd) { a.usd = xrsUsd; a.t = now; a.dirty = true; }
  athMem.set('xrs', a);
  if (a.dirty && db && now - (a.saved || 0) >= 60000) {
    a.dirty = false; a.saved = now;
    db.collection('ath').updateOne({ _id: 'xrs' }, { $set: { usd: a.usd, t: a.t, mc: 0, mcT: 0 } }, { upsert: true }).catch((e) => console.log('[db] ath save failed: ' + e.message));
  }
  if (now - xrsRec.lastSnap >= SNAP_MS) {
    const snap = { t: now, usd: xrsUsd, cum: xrsRec.volCum };
    xrsRec.hist.push(snap); xrsRec.lastSnap = now;
    while (xrsRec.hist.length && xrsRec.hist[0].t < cut) xrsRec.hist.shift();
    if (db) db.collection('xrs_snaps').insertOne(Object.assign({ d: new Date(now) }, snap)).catch((e) => console.log('[db] xrs save failed: ' + e.message));
  }
}

const xrsNet = { t: 0, v: null };
async function updateXrsNet() {
  if (Date.now() - xrsNet.t < 60000) return;
  xrsNet.t = Date.now();
  const j = await getJson(RPC + '/v2/stats', 6000);
  const d = j && j.data;
  if (!d || typeof d !== 'object') return;
  xrsNet.v = {
    height: num(d.block_height), validators: num(d.validator_count), accounts: num(d.total_accounts),
    txs: num(d.total_transactions), staked: num(d.total_staked) / 1e9, tps: num(d.tps_estimate),
  };
}

// Real supply, mining and XRS pool numbers from the node (the same feeds the Xeris DEX uses).
const xrsNode = { t: 0, mining: null, pool: null };
async function updateXrsNode() {
  if (Date.now() - xrsNode.t < 60000) return;
  xrsNode.t = Date.now();
  try {
    const j = await getJson(RPC + '/market/supply', 6000);
    const sp = j && j.supply, mn = j && j.mining;
    if (sp && sp.status === 'available' && num(sp.circulating_raw) > 0) {
      const dec = Math.pow(10, num(sp.decimals) || 9);
      xrsSupply.circ = num(sp.circulating_raw) / dec;
      if (mn && num(mn.genesis_allocation_raw) > 0 && num(mn.emission_cap_raw) > 0) xrsSupply.total = (num(mn.genesis_allocation_raw) + num(mn.emission_cap_raw)) / dec;
      xrsSupply.src = 'node';
      xrsNode.accounts = num(j.coverage && j.coverage.native_accounts) || xrsNode.accounts || 0;
      xrsNode.company = (j.policy && Array.isArray(j.policy.company_wallets) ? j.policy.company_wallets : []).filter((c) => c && ADDR_RE.test(c.address)).map((c) => ({ address: c.address, role: String(c.role || '').slice(0, 80) }));
      xrsNode.proposers = (Array.isArray(j.blocks) ? j.blocks : []).map((b) => b && b.proposer).filter((a) => ADDR_RE.test(a));
      xrsNode.mining = mn ? { mined: num(mn.total_mined_raw) / dec, cap: num(mn.emission_cap_raw) / dec, reward: num(mn.current_block_reward_xrs), wrapped: num(sp.wrapped_supply_raw) / dec } : null;
    }
  } catch (e) { /* keep the last values */ }
  try {
    const j = await getJson(RPC + '/v2/pools?limit=50', 8000);
    const p = ((j && j.pools) || []).find((x) => x && x.pool_id === XRS_POOL);
    if (p && Number.isFinite(Number(p.volume_24h))) xrsNode.pool = { vol24: Number(p.volume_24h), tvl: Number(p.total_value_locked) };
  } catch (e) { /* keep the last values */ }
}

// The node reports the XRS pool's volume_24h in an odd unit. Checked against the official Xeris DEX
// page: node value x 100000 = XRS traded, so USD volume = value x 100000 x XRS price.
// If the node ever starts returning a plain USD figure (a big number), it is used as is.
function xrsPoolVol() {
  const p = xrsNode.pool; if (!p || !(p.vol24 >= 0)) return null;
  if (p.vol24 < 1000 && xrsUsd > 0) return p.vol24 * 1e5 * xrsUsd;
  return p.vol24;
}
function xrsSeries() {
  const pts = xrsRec.pts, firstPt = pts.length ? pts[0][0] : Infinity;
  const src = [];
  for (const p of xrsRec.hist) if (p.t < firstPt && p.usd > 0) src.push([p.t, p.usd, p.cum]);
  for (const p of pts) if (p[1] > 0) src.push(p);
  return src;
}
function xrsView(tfKey) {
  const ser = xrsSeries();
  if (!(xrsUsd > 0) || !ser.length) return null;
  const tf = TFS[tfKey] ? tfKey : '5m';
  const now = Date.now();
  const chg = (ms) => {
    let ref = null;
    for (const p of ser) if (p[0] >= now - ms) { ref = p; break; }
    if (!ref) ref = ser[ser.length - 1];
    return (ref[1] > 0 && now - ref[0] >= 120000) ? (xrsUsd / ref[1] - 1) * 100 : null;
  };
  let vol = 0;
  for (let i = 1; i < ser.length; i++) if (ser[i][0] >= now - 86400e3 && ser[i][2] > ser[i - 1][2]) vol += ser[i][2] - ser[i - 1][2];
  const a = Object.assign({ usd: 0, t: 0 }, athMem.get('xrs'));
  for (const p of ser) if (p[1] > a.usd) { a.usd = p[1]; a.t = p[0]; }
  if (xrsUsd > a.usd) { a.usd = xrsUsd; a.t = now; }
  const sup = xrsSupply.total > 0 ? xrsSupply : null;
  const mcSupply = sup ? (sup.circ || sup.total) : 0;
  const xc = candlesFromSrc(ser, tf);
  return {
    price_usd: xrsUsd, chg1h: chg(3600e3), chg6h: chg(6 * 3600e3), chg24h: chg(86400e3),
    tf, candles: xc, mc_candles: mcSupply ? xc.map((c) => [c[0], c[1] * mcSupply, c[2] * mcSupply, c[3] * mcSupply, c[4] * mcSupply, c[5]]) : [], since: ser[0][0],
    liq: xrsNode.pool && xrsNode.pool.tvl > 0 ? xrsNode.pool.tvl : (xrsRec.pool ? xrsRec.pool.usdc * 2 : null),
    vol24: xrsPoolVol() != null ? xrsPoolVol() : vol, vol_src: xrsPoolVol() != null ? 'node' : 'est',
    mining: xrsNode.mining, links: xrsLinks(), banner: (overrides.get('xrs') || {}).banner || null,
    pool: XRS_POOL, net: xrsNet.v,
    supply: sup ? { total: sup.total, circ: sup.circ || null, src: sup.src } : null,
    mcap: mcSupply ? mcSupply * xrsUsd : null,
    fdv: sup ? sup.total * xrsUsd : null,
    ath: { price: a.usd, t: a.t, down_pct: (xrsUsd / a.usd - 1) * 100 },
  };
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
    progress: mode === 'curve' ? Math.max(0, Math.min(100, (1 - remain / Math.max(1, sale)) * 100)) : 100, // tokens sold / sale supply, same as the launchpad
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
  rec.orig = { sym: rec.m.sym, name: rec.m.name, img: rec.m.img, desc: rec.m.desc };
  applyOverride(rec);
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


const XRS_SITE = process.env.XRS_WEBSITE || 'https://xerisweb.com';
function xrsLinks() { return Object.assign({ website: XRS_SITE }, socials.get('xrs') || {}); }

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

function applyOverride(rec) {
  const o = overrides.get(rec.id);
  if (!o || !rec.m) return;
  if (o.sym) rec.m.sym = o.sym;
  if (o.name) rec.m.name = o.name;
  if (o.desc) rec.m.desc = o.desc;
  if (o.img) rec.m.img = o.img;
  rec.m.banner = o.banner || null;
  rec.m._al = null;
}
async function dbSaveOverride(id) {
  if (!db) return;
  try {
    const v = overrides.get(id);
    if (v) await db.collection('overrides').updateOne({ _id: id }, { $set: Object.assign({}, v, { u: Date.now() }) }, { upsert: true });
    else await db.collection('overrides').deleteOne({ _id: id });
  } catch (e) { console.log('[db] override save: ' + e.message); }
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
const pendingBanner = new Map(); // token id -> { buf, t }, waiting for the admin
function saveUpload(id, kind, buf, ct) {
  const rec = tokens.get(id);
  const key = id + '-' + kind + '-' + Date.now();
  const field = kind === 'logo' ? 'img' : 'banner';
  const o = Object.assign({}, overrides.get(id) || {});
  const old = o[field] && String(o[field]).startsWith('/img/') ? String(o[field]).slice(5) : null;
  o[field] = '/img/' + key;
  overrides.set(id, o);
  uploads.set(key, { ct, buf });
  if (old) { uploads.delete(old); if (db) db.collection('images').deleteOne({ _id: old }).catch(() => {}); }
  if (db) db.collection('images').updateOne({ _id: key }, { $set: { data: buf, ct, u: Date.now() } }, { upsert: true }).catch((e) => console.log('[db] image save: ' + e.message));
  if (rec && rec.m) { if (rec.orig) Object.assign(rec.m, rec.orig); rec.m.banner = null; applyOverride(rec); }
  dbSaveOverride(id);
  return o[field];
}
async function dbSavePendingBanner(id) {
  if (!db) return;
  try {
    const v = pendingBanner.get(id);
    if (v) await db.collection('pending_banners').updateOne({ _id: id }, { $set: { data: v.buf, t: v.t } }, { upsert: true });
    else await db.collection('pending_banners').deleteOne({ _id: id });
  } catch (e) { console.log('[db] pending banner save: ' + e.message); }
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
  const bo = boostOf(rec.id);
  const out = {
    boost: bo.mult, boost_until: bo.until,
    id: rec.id, sym: m.sym, name: m.name, img: m.img, status: rec.last.mode,
    price_xrs: m.px, price_usd: usd,
    // Same as Xeris: on the bonding curve market cap = tokens sold x price; on the DEX = total supply x price.
    mcap: (m.mode === 'graduated' ? m.total : m.circ) / 1e9 * m.px * xrsUsd, fdv: m.total / 1e9 * m.px * xrsUsd,
    vol24: v24x * xrsUsd, vol24_xrs: v24x,
    chg1h: c1 ? c1.pct : null, chg6h: c6 ? c6.pct : null, chg24h: c24 ? c24.pct : null,
    age_h: age == null ? null : age / 3600e3,
    progress: m.progress, trades: rec.last.tc,
    trades1h: c1 ? Math.max(0, rec.last.tc - c1.tc) : null,
    trades24: c24 ? Math.max(0, rec.last.tc - c24.tc) : null,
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
  return candlesFromSrc(series(rec).map((p) => [p[0], mc ? p[1] * p[3] / 1e9 : p[1], p[2]]), tf);
}
function candlesFromSrc(src, tf) {
  const step = TFS[tf];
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

// ── Holders ─────────────────────────────────────────────────────────────────
// The node lists holders ordered by address (not balance), 100 or so per page, so every page is read and ranked here.
async function fetchHolders(tokenId) {
  const rows = [];
  let after = '', count = null;
  for (let page = 0; page < 30; page++) {
    const q = '?limit=100' + (after ? '&after=' + encodeURIComponent(after) : '');
    let j;
    try { j = await getJson(RPC + '/v2/token/' + encodeURIComponent(tokenId) + '/holders' + q, 10000); }
    catch (e) { if (page === 0) j = await getJson(RPC + '/v2/token/' + encodeURIComponent(tokenId) + '/holders', 10000); else break; }
    for (const x of (Array.isArray(j && j.holders) ? j.holders : [])) rows.push({ a: String(x.address || ''), raw: num(x.balance) });
    if (count == null && Number.isFinite(Number(j && j.holder_count))) count = Number(j.holder_count);
    after = j && j.next_after ? String(j.next_after) : '';
    if (!after) break;
  }
  return { rows: rows.filter((x) => ADDR_RE.test(x.a) && x.raw > 0), count: count == null ? rows.length : count };
}
const holdersCache = new Map();
const tokenHolderAddrs = new Map(); // token id -> addresses (feeds the native XRS ranking)
async function holdersView(id, kind) {
  const isXrs = id === 'xrs';
  if (isXrs && kind !== 'wrapped') return nativeTopView();
  const rec = isXrs ? { m: { tokenId: 'xrs_native', total: xrsNode.mining && xrsNode.mining.wrapped > 0 ? xrsNode.mining.wrapped * 1e9 : 0, creator: '' } } : tokens.get(id);
  if (!rec || !rec.m || !rec.m.tokenId) return null;
  const ck = id + (isXrs ? ':w' : '');
  const hit = holdersCache.get(ck);
  if (hit && Date.now() - hit.t < 60000) return hit.v;
  const r = await fetchHolders(rec.m.tokenId);
  const total = rec.m.total > 0 ? rec.m.total : 0;
  r.rows.sort((p, q) => q.raw - p.raw);
  tokenHolderAddrs.set(id, r.rows.map((x) => x.a));
  const px = !isXrs && rec.m.px > 0 && xrsUsd > 0 ? rec.m.px * xrsUsd : 0;
  const st = new Map();
  if (!isXrs) for (const x of (tradesMem.get(id) || [])) {
    let o = st.get(x.w); if (!o) { o = { bu: 0, bk: 0, su: 0, sk: 0 }; st.set(x.w, o); }
    if (x.side === 'buy') { o.bu += x.usd || 0; o.bk += x.tok || 0; } else { o.su += x.usd || 0; o.sk += x.tok || 0; }
  }
  const creator = rec.m.creator, links = !isXrs && creator ? devLinks.get(creator) : null;
  const rawOf = new Map(); for (const x of r.rows) rawOf.set(x.a, x.raw);
  const row = (x) => {
    const o = { a: x.a, bal: x.raw / 1e9, pct: total > 0 ? x.raw / total * 100 : null, dev: x.a === creator, linked: !!(links && links.has(x.a) && x.a !== creator) };
    if (px > 0) o.usd = x.raw / 1e9 * px;
    if (!isXrs && rec.m.pool && x.a === rec.m.pool) o.pool = true;
    const s = st.get(x.a);
    if (s && s.bu > 0 && s.bk > 0 && px > 0) {
      const avg = s.bu / s.bk;
      const cc = circAt(rec, avg, null); // same market cap basis as the rest of the screener (tokens sold on a curve)
      o.avg_mc = avg * (cc > 0 ? cc : total) / 1e9;
      o.mult = (s.su + o.usd) / s.bu;
      if (s.sk > 0) { const realized = s.su - s.sk * avg; o.tag = realized > 0 ? 'Took profit' : realized < 0 ? 'Cutting losses' : null; }
    }
    return o;
  };
  let cluster = null;
  if (!isXrs && creator) {
    const devRaw = rawOf.get(creator) || 0, list = [];
    if (links) for (const [w, e] of links) { const raw = rawOf.get(w) || 0; list.push({ a: w, bal: raw / 1e9, pct: total > 0 ? raw / total * 100 : 0, dir: e.dir, t: e.t }); }
    list.sort((p, q) => q.bal - p.bal);
    const held = list.filter((x) => x.bal > 0);
    cluster = { dev: creator, dev_pct: total > 0 ? devRaw / total * 100 : 0, linked_seen: list.length, linked: held.slice(0, 20), pct: total > 0 ? (devRaw + held.reduce((n, x) => n + x.bal * 1e9, 0)) / total * 100 : 0, wallets: held.length + (devRaw > 0 ? 1 : 0) };
  }
  const v = {
    count: r.count,
    supply: total / 1e9,
    holders: r.rows.slice(0, 50).map(row),
    cluster,
    since: !isXrs && (tradesMem.get(id) || []).length ? tradesMem.get(id)[tradesMem.get(id).length - 1].t : null,
    t: Date.now(),
  };
  holdersCache.set(ck, { t: Date.now(), v });
  if (holdersCache.size > 150) holdersCache.delete(holdersCache.keys().next().value);
  return v;
}

// Native XRS balances. The node has no list of native holders, so the wallets the screener has seen
// (token holders, traders, producers, company wallets) are read one by one and ranked.
const nativeBal = new Map(); // address -> { raw, t }
const nativeState = { running: false, last: 0 };
function knownAddrs() {
  const set = new Set();
  for (const arr of tokenHolderAddrs.values()) for (const a of arr) set.add(a);
  for (const arr of tradesMem.values()) for (const x of arr) if (ADDR_RE.test(x.w)) set.add(x.w);
  for (const r of tokens.values()) if (r.m && ADDR_RE.test(r.m.creator)) set.add(r.m.creator);
  for (const a of xrsNode.proposers || []) set.add(a);
  for (const a of xrsNode.wrappedAddrs || []) set.add(a);
  return Array.from(set);
}
async function refreshNative() {
  if (nativeState.running) return;
  nativeState.running = true;
  try {
    // make sure token holders are known for every token (one pass at a time, spread over polls)
    let n = 0;
    for (const [id, r] of tokens) {
      if (!r.m || !r.m.tokenId || tokenHolderAddrs.has(id) || n >= 12) continue;
      n++;
      try { const f = await fetchHolders(r.m.tokenId); tokenHolderAddrs.set(id, f.rows.map((x) => x.a)); } catch (e) { /* later */ }
    }
    if (!xrsNode.wrappedAddrs) { try { const f = await fetchHolders('xrs_native'); xrsNode.wrappedAddrs = f.rows.map((x) => x.a); } catch (e) { /* later */ } }
    const list = knownAddrs().filter((a) => { const h = nativeBal.get(a); return !h || Date.now() - h.t > 600e3; }).slice(0, 500);
    let i = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (i < list.length) {
        const a = list[i++];
        try { const j = await getJson(RPC + '/v2/account/' + encodeURIComponent(a), 8000); const raw = num(j && j.data && j.data.balance); nativeBal.set(a, { raw, t: Date.now() }); } catch (e) { /* skip */ }
      }
    }));
    nativeState.last = Date.now();
  } catch (e) { console.log('[native] ' + e.message); }
  finally { nativeState.running = false; }
}
function nativeTopView() {
  const company = new Map((xrsNode.company || []).map((c) => [c.address, c.role]));
  const rows = [];
  for (const [a, h] of nativeBal) if (h.raw > 0 && !company.has(a)) rows.push({ a, raw: h.raw });
  rows.sort((p, q) => q.raw - p.raw);
  const circ = xrsSupply.circ > 0 ? xrsSupply.circ * 1e9 : 0;
  return {
    count: xrsNode.accounts || nativeBal.size,
    supply: circ / 1e9,
    seen: nativeBal.size,
    native: true,
    holders: rows.slice(0, 50).map((x) => ({ a: x.a, bal: x.raw / 1e9, pct: circ > 0 ? x.raw / circ * 100 : null, usd: xrsUsd > 0 ? x.raw / 1e9 * xrsUsd : null, dev: false })),
    t: Date.now(),
  };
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
    desc: m.desc, banner: m.banner || null, creator: m.creator, collected: m.collected, target: m.target,
    vest_max_sell_pct: m.vestMax, pool: m.pool,
    tf, candles: buildCandles(rec, tf, false), mc_candles: buildCandles(rec, tf, true),
    since: (() => { const x = Math.min(rec.pts && rec.pts.length ? rec.pts[0][0] : Infinity, rec.hist[0] ? rec.hist[0].t : Infinity); return Number.isFinite(x) ? x : null; })(),
    mc_est: m.mode !== 'graduated',
    ath: athOf(rec),
    act: activityView(rec, m.px * xrsUsd),
    info,
  });
}

// ── Polling loop ────────────────────────────────────────────────────────────
// ── Live trades, read from blocks ───────────────────────────────────────────
// The node has no trades list, so every block with transactions is read and the swaps are picked out.
const tradesMem = new Map();      // token id (or 'xrs') -> trades, newest first
const tradeSigs = new Set();
const tradeMethods = {};          // method name -> count (for diagnosis, shown on /healthz)
const tradeScan = { last: 0, busy: false, started: false };
const TRADES_KEEP = 1000;
const BACKFILL_SLOTS = Number(process.env.TRADES_BACKFILL_SLOTS) || 6000;

function tradeTarget(contractId) {
  if (contractId === XRS_POOL) return { id: 'xrs', kind: 'xrs' };
  const id = String(contractId || '').toLowerCase().replace(/^lp_/, '');
  const rec = tokens.get(id);
  if (rec && rec.m) return { id, kind: 'curve', rec };
  for (const r of tokens.values()) if (r.m && r.m.pool && r.m.pool === contractId) return { id: r.id, kind: 'pool', rec: r };
  return null;
}
function usdNear(rec, t) {
  const s = series(rec);
  if (!s.length) return 0;
  let best = s[0];
  for (const p of s) { if (p[0] <= t) best = p; else break; }
  return best[1] || 0;
}
const ARG_KEYS = ['amount_in', 'input_amount', 'token_amount', 'xrs_amount', 'amount_xrs', 'xrs_in', 'amount', 'input'];
function parseTrade(tx, t) {
  const d = tx && tx.details;
  if (!d || !d.contract_id || !d.method) return null;
  const tg = tradeTarget(d.contract_id);
  if (!tg) return null;
  const meth = String(d.method);
  const a = d.args || {};
  let side = null;
  if (/sell/.test(meth)) side = 'sell'; else if (/buy/.test(meth)) side = 'buy';
  else if (meth === 'swap_a_to_b') side = 'sell';
  else if (meth === 'swap_b_to_a') side = 'buy';
  const it = String(a.input_token || a.token_in || '');
  if (it && tg.kind === 'pool' && tg.rec.m.tokenId) side = it === tg.rec.m.tokenId ? 'sell' : 'buy';
  if (it && tg.kind === 'xrs') side = /xrs/.test(it) ? 'sell' : 'buy';
  tradeMethods[meth] = (tradeMethods[meth] || 0) + 1;
  if (!side) return null;
  let raw = 0;
  for (const k of ARG_KEYS) if (a[k] != null && num(a[k]) > 0) { raw = num(a[k]); break; }
  if (!(raw > 0)) return null;
  const xu = xrsUsd > 0 ? xrsUsd : 0;
  let tok = 0, xrs = 0, usd = 0;
  if (tg.kind === 'xrs') {
    if (side === 'sell') { xrs = raw / 1e9; usd = xrs * xu; }
    else { usd = raw / 1e6; xrs = xu > 0 ? usd / xu : 0; }
    tok = xrs;
  } else {
    const px = usdNear(tg.rec, t);
    if (side === 'sell') { tok = raw / 1e9; usd = tok * px; xrs = xu > 0 ? usd / xu : 0; }
    else { xrs = raw / 1e9; usd = xrs * xu; tok = px > 0 ? usd / px : 0; }
  }
  return { id: tg.id, side, w: String(tx.from || ''), tok, xrs, usd, t, s: String(tx.signature || ''), m: meth };
}
function addTrade(tr) {
  if (tradeSigs.has(tr.s)) return false;
  tradeSigs.add(tr.s);
  actAdd(tr);
  const arr = tradesMem.get(tr.id) || [];
  arr.push(tr); arr.sort((x, y) => y.t - x.t);
  if (arr.length > TRADES_KEEP) arr.length = TRADES_KEEP;
  tradesMem.set(tr.id, arr);
  return true;
}
// ── Activity windows (5m / 1h / 6h / 24h): per-minute buckets kept for 25 hours ──
const actMem = new Map();   // token id -> Map(minute -> { n, b, s, bv, sv, bw:Set, sw:Set })
let actFrom = null;         // earliest time the recorded trades cover
function actAdd(tr) {
  if (!tr || !(tr.t > Date.now() - 25 * 3600e3)) return;
  const mn = Math.floor(tr.t / 60000);
  let m = actMem.get(tr.id); if (!m) { m = new Map(); actMem.set(tr.id, m); }
  let b = m.get(mn); if (!b) { b = { n: 0, b: 0, s: 0, bv: 0, sv: 0, bw: new Set(), sw: new Set() }; m.set(mn, b); }
  const usd = Number(tr.usd) || 0;
  b.n++;
  if (tr.side === 'buy') { b.b++; b.bv += usd; b.bw.add(tr.w); } else { b.s++; b.sv += usd; b.sw.add(tr.w); }
}
setInterval(() => { const c = Math.floor((Date.now() - 25 * 3600e3) / 60000); for (const m of actMem.values()) for (const k of Array.from(m.keys())) if (k < c) m.delete(k); }, 300e3).unref();
// swaps in the XRS/xUSDC pool over the last 24 hours (counted from the same blocks as token trades)
function xrsPoolTx24() {
  const m = actMem.get('xrs'); if (!m) return 0;
  const cut = Date.now() - 86400e3; let n = 0;
  for (const [mn, b] of m) if ((mn + 1) * 60000 > cut) n += b.n;
  return n;
}
function activityView(rec, usd) {
  const now = Date.now(), m = actMem.get(rec.id), wins = {};
  const defs = { '5m': 300e3, '1h': 3600e3, '6h': 6 * 3600e3, '24h': 86400e3 };
  for (const k of Object.keys(defs)) {
    const cut = now - defs[k], o = { tx: 0, buys: 0, sells: 0, vol: 0, bvol: 0, svol: 0 }, bw = new Set(), sw = new Set(), all = new Set();
    if (m) for (const [mn, b] of m) {
      if ((mn + 1) * 60000 <= cut) continue;
      o.tx += b.n; o.buys += b.b; o.sells += b.s; o.bvol += b.bv; o.svol += b.sv;
      b.bw.forEach((w) => { bw.add(w); all.add(w); }); b.sw.forEach((w) => { sw.add(w); all.add(w); });
    }
    o.vol = o.bvol + o.svol; o.buyers = bw.size; o.sellers = sw.size; o.traders = all.size;
    const c = windowChange(rec, defs[k], now, usd);
    o.chg = c ? c.pct : null;
    wins[k] = o;
  }
  return { from: actFrom, wins };
}
// ── Dev links: wallets that exchanged tokens or XRS directly with a token's dev wallet ──
const devLinks = new Map();   // creator -> Map(wallet -> { t, dir: 'out' (dev sent) | 'in' (sent to dev), n })
const txTypes = {};           // tx_type -> count (diagnosis, shown on /healthz)
const txSample = {};          // tx_type -> field names of the first one seen (names only)
function addLink(dev, w, dir, t) {
  let m = devLinks.get(dev); if (!m) { m = new Map(); devLinks.set(dev, m); }
  const cur = m.get(w);
  if (cur) { cur.n++; cur.t = Math.max(cur.t, t); if (cur.dir !== dir) cur.dir = 'both'; }
  else { if (m.size >= 200) return; m.set(w, { t, dir, n: 1 }); }
  const e = m.get(w);
  if (db) db.collection('devlinks').updateOne({ _id: dev + ':' + w }, { $set: { dev, w, dir: e.dir, t: e.t, n: e.n } }, { upsert: true }).catch(() => {});
}
function linkTx(tx, t, creators) {
  const from = String(tx.from || '');
  const d = tx.details && typeof tx.details === 'object' ? tx.details : {}, a = d.args && typeof d.args === 'object' ? d.args : {};
  const isCall = /^contract_call/.test(String(tx.tx_type || ''));
  if (isCall && !/transfer|send/i.test(String(d.method || ''))) return;
  const c = [tx.recipient, d.to, d.recipient, d.destination, d.receiver, d.to_address, a.to, a.recipient, a.destination, a.receiver, a.to_address, a.dest];
  if (!isCall) c.unshift(tx.to);
  let to = '';
  for (const x of c) if (typeof x === 'string' && ADDR_RE.test(x)) { to = x; break; }
  if (!to || !ADDR_RE.test(from) || to === from) return;
  if (creators.has(from)) addLink(from, to, 'out', t);
  if (creators.has(to)) addLink(to, from, 'in', t);
}
async function scanTrades() {
  if (tradeScan.busy || !(slotInfo.slot > 0)) return;
  tradeScan.busy = true;
  try {
    const head = slotInfo.slot - 3;
    if (!tradeScan.started) { tradeScan.started = true; if (!tradeScan.last) { tradeScan.last = head - BACKFILL_SLOTS; if (tradeScan.resumeTs) { const back = Math.ceil((Date.now() - tradeScan.resumeTs) / (slotInfo.msPerSlot || 4000)) + 10; if (back < BACKFILL_SLOTS) tradeScan.last = head - back; } } }
    if (tradeScan.started && actFrom === null) { const est = Date.now() - Math.max(0, head - tradeScan.last) * (slotInfo.msPerSlot || 4000); actFrom = est; }
    // list recent blocks, newest first, until we are back at the last slot that was read
    const todo = [];
    for (let page = 1; page <= 80; page++) {
      const j = await getJson(RPC + '/v2/blocks?page=' + page + '&page_size=100', 12000);
      const b = ((j && (j.data || j.blocks)) || []).map((x) => ({ slot: num(x.slot), n: num(x.tx_count != null ? x.tx_count : x.transaction_count), ts: num(x.poh_timestamp) })).filter((x) => x.slot > 0);
      if (!b.length) break;
      for (const x of b) if (x.slot > tradeScan.last && x.slot <= head && x.n > 0) todo.push(x);
      if (Math.min(...b.map((x) => x.slot)) <= tradeScan.last + 1) break;
    }
    todo.sort((x, y) => x.slot - y.slot);
    const creators = new Set(); for (const r of tokens.values()) if (r.m && ADDR_RE.test(r.m.creator)) creators.add(r.m.creator);
    let pendingSlot = 0, saved = 0;
    for (const bl of todo) {
      const d = await getJson(RPC + '/v2/block/slot/' + bl.slot, 10000).catch(() => null);
      const txs = (d && d.data && d.data.transactions) || [];
      for (const tx of txs) {
        const ty = String(tx.tx_type || '?').split(':')[0];
        txTypes[ty] = (txTypes[ty] || 0) + 1;
        if (!txSample[ty]) txSample[ty] = { tx: Object.keys(tx).slice(0, 20), details: tx.details && typeof tx.details === 'object' ? Object.keys(tx.details).slice(0, 20) : null, args: tx.details && tx.details.args && typeof tx.details.args === 'object' ? Object.keys(tx.details.args).slice(0, 20) : null };
        if (!/^contract_call/.test(String(tx.tx_type || ''))) { try { linkTx(tx, bl.ts || Date.now(), creators); } catch (e) { /* ignore */ } continue; }
        const tr = parseTrade(tx, bl.ts || Date.now());
        if (!tr) { try { linkTx(tx, bl.ts || Date.now(), creators); } catch (e) { /* ignore */ } continue; }
        if (tradeSigs.has(tr.s)) continue;
        let ok = false;
        try {
          const f = await getJson(RPC + '/v2/tx/' + encodeURIComponent(tr.s), 8000);
          const st = f && f.data && f.data.status;
          const ins = (f && f.data && f.data.instructions) || [];
          if (st === 'confirmed' && ins.every((i) => !i.status || i.status === 'confirmed')) ok = true;
          else if (st !== 'failed' && !ins.some((i) => i.status === 'failed')) { if (!pendingSlot) pendingSlot = bl.slot; }
        } catch (e) { if (!pendingSlot) pendingSlot = bl.slot; }
        if (ok && addTrade(tr)) {
          saved++;
          try { buybot.onBuy(tr); } catch (e) { /* alerts must never stop the scan */ }
          if (db) db.collection('trades').insertOne(Object.assign({ _id: tr.s, d: new Date(tr.t) }, tr)).catch(() => {});
        }
      }
    }
    tradeScan.last = pendingSlot ? pendingSlot - 1 : head;
    buybot.arm();
    if (saved) console.log('[trades] +' + saved + ', last slot ' + tradeScan.last);
  } catch (e) { console.log('[trades] ' + e.message); }
  finally { tradeScan.busy = false; }
}
// what a wallet holds right now: 'xrs' = plain XRS, otherwise a token id (used by the buy alerts)
async function walletHoldings(wallet, what) {
  if (!ADDR_RE.test(String(wallet || '')) || !what) return null;
  try {
    if (what === 'xrs') {
      const j = await getJson(RPC + '/v2/account/' + encodeURIComponent(wallet), 6000);
      const raw = j && j.data && j.data.balance;
      return raw != null && Number.isFinite(Number(raw)) ? Number(raw) / 1e9 : null;
    }
    const j = await getJson(RPC + '/token/accounts/' + encodeURIComponent(wallet), 6000);
    const arr = Array.isArray(j) ? j : (j && (j.accounts || j.token_accounts || j.tokens || j.data)) || [];
    for (const a of Array.isArray(arr) ? arr : []) {
      if (a && (a.token_id || a.mint || a.token || a.id) === what) { const b = a.balance != null ? a.balance : a.amount; return Number.isFinite(Number(b)) ? Number(b) / Math.pow(10, a.decimals || 9) : null; }
    }
    return 0;
  } catch (e) { return null; }
}
const walletBalCache = new Map(); // token id -> { t, map(address -> raw balance) }
async function walletView(id, addr) {
  const rec = tokens.get(id);
  if (!rec || !rec.m) return null;
  const arr = tradesMem.get(id) || [];
  const b = { usd: 0, tok: 0, n: 0 }, sl = { usd: 0, tok: 0, n: 0 };
  let first = 0, last = 0;
  for (const x of arr) {
    if (x.w !== addr) continue;
    const o = x.side === 'buy' ? b : sl;
    o.usd += x.usd || 0; o.tok += x.tok || 0; o.n++;
    first = first ? Math.min(first, x.t) : x.t; last = Math.max(last, x.t);
  }
  let bal = null;
  if (rec.m.tokenId) {
    let hit = walletBalCache.get(id);
    if (!hit || Date.now() - hit.t > 60000) {
      try {
        const r = await fetchHolders(rec.m.tokenId);
        const map = new Map(); for (const x of r.rows) map.set(x.a, x.raw);
        hit = { t: Date.now(), map };
        walletBalCache.set(id, hit);
        if (walletBalCache.size > 150) walletBalCache.delete(walletBalCache.keys().next().value);
      } catch (e) { hit = null; }
    }
    if (hit) bal = (hit.map.get(addr) || 0) / 1e9;
  }
  const px = rec.m.px * xrsUsd;
  const balUsd = bal != null ? bal * px : null;
  const pnl = sl.usd + (balUsd || 0) - b.usd;
  return { wallet: addr, bought: b, sold: sl, balance: bal, balance_usd: balUsd, pnl, first, last, since: arr.length ? arr[arr.length - 1].t : null, trades_seen: arr.length };
}
function tradesView(id) {
  const arr = tradesMem.get(id) || [];
  return { trades: arr.slice(0, 100).map((x) => ({ side: x.side, w: x.w, tok: x.tok, xrs: x.xrs, usd: x.usd, t: x.t, s: /^[1-9A-HJ-NP-Za-km-z]{40,110}$/.test(String(x.s || '')) ? x.s : '' })), count: arr.length, since: tradeScan.last > 0 ? Date.now() - Math.max(0, slotInfo.slot - tradeScan.last) * (slotInfo.msPerSlot || 4000) : null };
}

async function poll() {
  try {
    try { await updateXrsPrice(); } catch (e) { console.log('[poll] xrs price: ' + e.message); }
    updateXrsNode().catch(() => {});
    updateXrsNet().catch(() => {});
    try { await updateSlot(); } catch (e) { console.log('[poll] slot: ' + e.message); }
    const ids = await listLaunchpadIds();
    await runPool(ids, 8, loadToken);
    updatedAt = Date.now();
    scanTrades().catch(() => {});
    refreshNative().catch(() => {});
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
      await db.collection('xrs_snaps').createIndex({ d: 1 }, { expireAfterSeconds: Math.floor(KEEP_MS / 1000) });
      const xd = await db.collection('xrs_snaps').find({ t: { $gte: Date.now() - KEEP_MS } }).sort({ t: 1 }).toArray();
      for (const d of xd) { xrsRec.hist.push({ t: d.t, usd: d.usd, cum: d.cum }); xrsRec.lastSnap = d.t; }
    } catch (e) { console.log('[db] xrs load: ' + e.message); }
    try {
      await db.collection('trades').createIndex({ d: 1 }, { expireAfterSeconds: Math.floor(KEEP_MS / 1000) });
      await db.collection('trades').createIndex({ t: -1 });
      let maxSlotTs = 0;
      for (const d of await db.collection('trades').find({}).sort({ t: -1 }).limit(4000).toArray()) {
        if (d && d.s && d.id && ['buy', 'sell'].includes(d.side)) { addTrade({ id: String(d.id), side: d.side, w: String(d.w || ''), tok: num(d.tok), xrs: num(d.xrs), usd: num(d.usd), t: num(d.t), s: String(d.s), m: String(d.m || '') }); if (num(d.t) > maxSlotTs) maxSlotTs = num(d.t); if (actFrom === null || num(d.t) < actFrom) actFrom = num(d.t); }
      }
      if (maxSlotTs) tradeScan.resumeTs = maxSlotTs;
    } catch (e) { console.log('[db] trades load: ' + e.message); }
    try {
      for (const d of await db.collection('devlinks').find({}).limit(5000).toArray()) {
        if (d && ADDR_RE.test(String(d.dev)) && ADDR_RE.test(String(d.w))) { let m = devLinks.get(d.dev); if (!m) { m = new Map(); devLinks.set(d.dev, m); } m.set(d.w, { t: num(d.t), dir: ['out', 'in', 'both'].includes(d.dir) ? d.dir : 'out', n: num(d.n) || 1 }); }
      }
    } catch (e) { console.log('[db] devlinks load: ' + e.message); }
    try {
      for (const d of await db.collection('images').find({}).toArray()) {
        if (d && typeof d._id === 'string' && d.data) { const buf = Buffer.from(d.data.buffer || d.data); const ct = imgType(buf); if (ct) uploads.set(d._id, { ct, buf }); }
      }
    } catch (e) { console.log('[db] images load: ' + e.message); }
    try {
      for (const d of await db.collection('overrides').find({}).toArray()) {
        if (!d || typeof d._id !== 'string') continue;
        const o = {};
        if (d.name) o.name = cleanText(d.name, 60);
        if (d.sym) o.sym = cleanText(d.sym, 16);
        if (d.desc) o.desc = cleanText(d.desc, 500);
        if (d.img && cleanImg(d.img)) o.img = d.img;
        if (d.banner && cleanImg(d.banner)) o.banner = d.banner;
        if (Object.keys(o).length) overrides.set(d._id, o);
      }
    } catch (e) { console.log('[db] overrides load: ' + e.message); }
    try {
      for (const d of await db.collection('ath').find({}).toArray()) {
        if (d && typeof d._id === 'string' && d.usd > 0) athMem.set(d._id, { usd: Number(d.usd) || 0, t: Number(d.t) || 0, mc: Number(d.mc) || 0, mcT: Number(d.mcT) || 0, dirty: false, saved: Date.now() });
      }
    } catch (e) { console.log('[db] ath load: ' + e.message); }
    try {
      for (const d of await db.collection('socials').find({}).toArray()) {
        const v = {};
        for (const k of SOC_KINDS) { const c = cleanLink(k, d[k]); if (c) v[k] = c; }
        if (/^[a-z0-9]+-[a-z0-9]+$/i.test(String(d.id)) || String(d.id) === 'xrs') socials.set(String(d.id).toLowerCase(), v);
      }
      for (const d of await db.collection('social_requests').find({}).limit(500).toArray()) {
        const v = { id: String(d.id).toLowerCase(), t: Number(d.t) || Date.now() };
        for (const k of SOC_KINDS) { const c = cleanLink(k, d[k]); if (c) v[k] = c; }
        pendingSoc.set(v.id, v);
      }
      for (const d of await db.collection('pending_banners').find({}).limit(500).toArray()) {
        if (d && typeof d._id === 'string' && d.data) { const buf = Buffer.from(d.data.buffer || d.data); if (imgType(buf) === 'image/jpeg') pendingBanner.set(d._id, { buf, t: Number(d.t) || Date.now() }); }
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
  '/xrs.png': ['xrs.png', 'image/png'],
  '/xeris-x.png': ['xeris-x.png', 'image/png'],
  '/buy-banner.jpg': ['buy-banner.jpg', 'image/jpeg'],
  '/buy-banner-xeris.jpg': ['buy-banner-xeris.jpg', 'image/jpeg'],
  '/ari-logo.png': ['ari-logo.png', 'image/png'],
  '/ari-banner.jpg': ['ari-banner.jpg', 'image/jpeg'],
  '/fonts/inter-400.woff': ['fonts/inter-400.woff', 'font/woff'],
  '/fonts/inter-500.woff': ['fonts/inter-500.woff', 'font/woff'],
  '/fonts/inter-600.woff': ['fonts/inter-600.woff', 'font/woff'],
  '/fonts/inter-700.woff': ['fonts/inter-700.woff', 'font/woff'],
  '/fonts/inter-800.woff': ['fonts/inter-800.woff', 'font/woff'],
  '/docs': ['docs.html', 'text/html; charset=utf-8'],
  '/tokenomics': ['tokenomics.html', 'text/html; charset=utf-8'],
  '/terms': ['terms.html', 'text/html; charset=utf-8'],
  '/privacy': ['privacy.html', 'text/html; charset=utf-8'],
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
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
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


// SECURITY: the client can send its own X-Forwarded-For, so the FIRST entry can be forged. The proxy in front of us appends the real address LAST.
function getIp(req) { const xs = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean); return (xs.length ? xs[xs.length - 1] : '') .slice(0, 64) || req.socket.remoteAddress || '?'; }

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

// Builds the XRS holder snapshot CSV from every wallet the screener has seen.
async function xrsSnapshotCsv() {
  const t0 = Date.now();
  const wx = new Map();
  try { const f = await fetchHolders('xrs_native'); for (const x of f.rows) wx.set(x.a, x.raw); } catch (e) { /* wXRS list unavailable */ }
  const addrs = new Set(knownAddrs()); for (const a of wx.keys()) addrs.add(a);
  for (const a of nativeBal.keys()) addrs.add(a);
  const list = Array.from(addrs), bal = new Map();
  let i = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (i < list.length) {
      const a = list[i++];
      for (let k = 0; k < 2; k++) {
        try { const j = await getJson(RPC + '/v2/account/' + encodeURIComponent(a), 8000); bal.set(a, num(j && j.data && j.data.balance)); nativeBal.set(a, { raw: bal.get(a), t: Date.now() }); break; } catch (e) { /* retry once */ }
      }
    }
  }));
  const company = new Map((xrsNode.company || []).map((c) => [c.address, c.role]));
  const rows = list.map((a) => ({ a, n: bal.has(a) ? bal.get(a) : null, w: wx.get(a) || 0 })).filter((r) => (r.n || 0) > 0 || r.w > 0);
  rows.sort((p1, q1) => ((q1.n || 0) + q1.w) - ((p1.n || 0) + p1.w));
  const miss = list.filter((a) => !bal.has(a)).length;
  const f9 = (x) => (x / 1e9).toFixed(9);
  let csv = '# XRS holder snapshot ' + new Date().toISOString() + ' | ' + rows.length + ' wallets with a balance, ' + list.length + ' wallets checked, ' + miss + ' could not be read | node reports ' + (xrsNode.accounts || '?') + ' accounts | only wallets this screener has seen are included\n';
  csv += 'rank,address,xrs,wxrs,total,note\n';
  rows.forEach((r, k) => { csv += (k + 1) + ',' + r.a + ',' + (r.n == null ? '' : f9(r.n)) + ',' + f9(r.w) + ',' + f9((r.n || 0) + r.w) + ',' + String(company.get(r.a) || '').replace(/[",\n]/g, ' ') + '\n'; });
  console.log('[snapshot] xrs holders', rows.length, 'of', list.length, 'checked in', Date.now() - t0, 'ms');
  return csv;
}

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
  return rec && rec.m ? { id, sym: rec.m.sym, name: rec.m.name, desc: rec.m.desc, img: rec.m.img, edited: overrides.has(id), banner: rec.m.banner || null, creator: rec.m.creator, links: linksFor(rec) } : { id, sym: '?', name: '', creator: '', links: {} };
}

function handlePost(req, res, p) {
  const ip = getIp(req);
  if (limited(ip)) return sendJson(res, 429, { error: 'rate limited' }, true);
  const ct = String(req.headers['content-type'] || '');
  if (!ct.toLowerCase().startsWith('application/json')) return sendJson(res, 415, { error: 'json only' }, true);

  if (p === '/api/socials/submit') {
    if (recent(submitHits, ip, 3600e3).length >= 6) return sendJson(res, 429, { error: 'Too many submissions. Try again later.' }, true);
    return readJson(req, res, 420 * 1024, (b) => {
      const id = String(b.id || '').toLowerCase();
      if (!LP_ID_RE.test(id) || !tokens.get(id) || !tokens.get(id).m) return sendJson(res, 404, { error: 'Unknown token' }, true);
      const r = pickLinks(b);
      if (r.error) return sendJson(res, 400, { error: r.error }, true);
      let bbuf = null;
      if (b.banner) {
        const raw = String(b.banner);
        if (!/^[A-Za-z0-9+\/=]+$/.test(raw)) return sendJson(res, 400, { error: 'Bad banner picture' }, true);
        bbuf = Buffer.from(raw, 'base64');
        if (bbuf.length > 300 * 1024) return sendJson(res, 413, { error: 'Banner picture is too big' }, true);
        if (imgType(bbuf) !== 'image/jpeg') return sendJson(res, 400, { error: 'Banner must be a picture' }, true);
      }
      if (!Object.keys(r.links).length && !bbuf) return sendJson(res, 400, { error: 'Add at least one link or a banner' }, true);
      if (pendingSoc.size >= 300 && !pendingSoc.has(id) && !pendingBanner.has(id)) return sendJson(res, 503, { error: 'Review queue is full. Try later.' }, true);
      submitHits.get(ip).push(Date.now());
      const entry = Object.assign({ id, t: Date.now() }, r.links);
      pendingSoc.set(id, entry);
      dbSavePending(id);
      if (bbuf) { pendingBanner.set(id, { buf: bbuf, t: Date.now() }); dbSavePendingBanner(id); }
      return sendJson(res, 200, { ok: true }, true);
    });
  }

  if (p === '/api/vote') {
    if (recent(voteHits, ip, 3600e3).length >= 40) return sendJson(res, 429, { error: 'Too many votes. Try again later.' }, true);
    return readJson(req, res, 512, (b) => {
      const id = String(b.id || '').toLowerCase(), r = String(b.r || '');
      if (id !== 'xrs' && !(tokens.get(id) && tokens.get(id).m)) return sendJson(res, 404, { error: 'Unknown token' }, true);
      if (!REACTS.includes(r) && r !== 'none') return sendJson(res, 400, { error: 'Bad vote' }, true);
      const ua = String(req.headers['user-agent'] || '');
      if (!ua || BOT_RE.test(ua)) return sendJson(res, 400, { error: 'Not allowed' }, true);
      let m = votes.get(id); if (!m) { m = new Map(); votes.set(id, m); }
      const v = voterId(req);
      if (!m.has(v) && m.size >= 20000) return sendJson(res, 503, { error: 'Voting is full for this token' }, true);
      voteHits.get(ip).push(Date.now());
      if (r === 'none' || m.get(v) === r) m.delete(v); else m.set(v, r);
      voteDirty.add(id);
      return sendJson(res, 200, sentiment(id, req), true);
    });
  }

  // a visitor likes or unlikes a comment (one like per visitor)
  if (p === '/api/comments/like') {
    if (recent(cmLikeHits, ip, 3600e3).length >= 120) return sendJson(res, 429, { error: 'Too many likes. Try again later.' }, true);
    return readJson(req, res, 256, (b) => {
      const cid = String(b.id || '');
      let found = null; for (const a of comments.values()) { const c = a.find((x) => x.id === cid); if (c && !c.hid) { found = c; break; } }
      if (!found) return sendJson(res, 404, { error: 'Not found' }, true);
      const ua = String(req.headers['user-agent'] || ''); if (!ua || BOT_RE.test(ua)) return sendJson(res, 400, { error: 'Not allowed' }, true);
      const me = voterId(req), lk = found.lk || (found.lk = []), i = lk.indexOf(me);
      if (i >= 0) lk.splice(i, 1); else { if (lk.length >= 2000) return sendJson(res, 503, { error: 'Full' }, true); lk.push(me); }
      cmLikeHits.get(ip).push(Date.now());
      if (db) db.collection('comments').updateOne({ id: cid }, { $set: { lk } }).catch(() => {});
      return sendJson(res, 200, { ok: true, likes: lk.length, liked: i < 0 }, true);
    });
  }
  // a visitor flags a comment; three different visitors hide it until the admin looks
  if (p === '/api/comments/report') {
    if (recent(cmReportHits, ip, 3600e3).length >= 10) return sendJson(res, 429, { error: 'Too many reports. Try again later.' }, true);
    return readJson(req, res, 256, (b) => {
      const cid = String(b.id || '');
      let found = null; for (const a of comments.values()) { const c = a.find((x) => x.id === cid); if (c) { found = c; break; } }
      if (!found) return sendJson(res, 404, { error: 'Not found' }, true);
      const ua = String(req.headers['user-agent'] || ''); if (!ua || BOT_RE.test(ua)) return sendJson(res, 400, { error: 'Not allowed' }, true);
      const k = voterId(req) + '|' + cid;
      if (!cmReports.has(k)) {
        if (cmReports.size > 50000) cmReports.clear(); cmReports.add(k); cmReportHits.get(ip).push(Date.now()); found.rep = (found.rep || 0) + 1; if (found.rep >= 3) found.hid = true;
        if (db) db.collection('comments').updateOne({ id: cid }, { $set: { rep: found.rep, hid: !!found.hid } }).catch(() => {});
      }
      return sendJson(res, 200, { ok: true }, true);
    });
  }
  // from the trading bot only (its key is SNAPSHOT_KEY), because only the bot knows who has a bet on a token
  if (p === '/api/comments/post' || p === '/api/comments/mod') {
    const ck = cmKey(req, ip);
    if (ck === 'off') return sendJson(res, 404, { error: 'not found' }, true);
    if (ck === 'limit') return sendJson(res, 429, { error: 'Too many attempts' }, true);
    if (ck === 'bad') return sendJson(res, 401, { error: 'Wrong key' }, true);
    if (p === '/api/comments/mod') {
      return readJson(req, res, 512, (b) => {
        if (b.act === 'del') {
          const cid = String(b.id || ''); let n = 0;
          for (const [tid, a] of comments) { const i = a.findIndex((x) => x.id === cid); if (i >= 0) { a.splice(i, 1); n++; if (!a.length) comments.delete(tid); } }
          if (db) db.collection('comments').deleteOne({ id: cid }).catch(() => {});
          cmPrune();
          return sendJson(res, 200, { ok: true, removed: n }, true);
        }
        if (b.act === 'ban' && /^[a-f0-9]{8,16}$/.test(String(b.uid || ''))) {
          const uid = String(b.uid); cmBans.add(uid); let n = 0;
          for (const [tid, a] of comments) { const keep = a.filter((x) => x.uid !== uid); n += a.length - keep.length; if (keep.length) comments.set(tid, keep); else comments.delete(tid); }
          if (db) { db.collection('comment_bans').updateOne({ _id: uid }, { $set: { t: Date.now() } }, { upsert: true }).catch(() => {}); db.collection('comments').deleteMany({ uid }).catch(() => {}); }
          cmPrune();
          return sendJson(res, 200, { ok: true, removed: n }, true);
        }
        return sendJson(res, 400, { error: 'bad request' }, true);
      });
    }
    return readJson(req, res, 2048, (b) => {
      const tid = String(b.tid || '').toLowerCase(), uid = String(b.uid || ''), name = String(b.name || ''), side = String(b.side || '');
      if (tid !== 'xrs' && !(tokens.get(tid) && tokens.get(tid).m)) return sendJson(res, 404, { error: 'Unknown token' }, true);
      if (!/^[a-f0-9]{8,16}$/.test(uid) || !/^Player [A-Z0-9]{4}$/.test(name) || !['', 'UP', 'DOWN', 'YES', 'NO'].includes(side)) return sendJson(res, 400, { error: 'bad request' }, true);
      if (cmBans.has(uid)) return sendJson(res, 403, { error: 'You can no longer comment.' }, true);
      const pid = String(b.pid || '');
      let parent = null;
      if (pid) {
        if (!/^c[a-z0-9]{6,24}$/.test(pid)) return sendJson(res, 400, { error: 'bad request' }, true);
        const arr = comments.get(tid) || [];
        parent = arr.find((x) => x.id === pid && !x.pid && !x.hid);
        if (!parent) return sendJson(res, 404, { error: 'That comment is gone.' }, true);
        if (arr.filter((x) => x.pid === pid).length >= 50) return sendJson(res, 400, { error: 'This thread is full.' }, true);
      }
      const text = cmClean(b.text);
      if (text.length < 2 || text.length > 280) return sendJson(res, 400, { error: 'Write 2 to 280 characters.' }, true);
      if (CM_BAD.test(text)) return sendJson(res, 400, { error: 'No links, usernames, addresses or contract ids in comments.' }, true);
      const now = Date.now(), hits = (cmPostHits.get(uid) || []).filter((t) => now - t < 86400e3);
      if (hits.length && now - hits[hits.length - 1] < 30e3) return sendJson(res, 429, { error: 'Wait a few seconds before the next comment.' }, true);
      if (hits.length >= 20) return sendJson(res, 429, { error: 'Daily comment limit reached.' }, true);
      hits.push(now); cmPostHits.set(uid, hits);
      const c = { id: 'c' + now.toString(36) + crypto.randomBytes(3).toString('hex'), uid, name, side, text, t: now, rep: 0, hid: false, pid, lk: [] };
      const a = comments.get(tid) || []; a.push(c); while (a.length > 500) { const old = a.shift(); if (db) db.collection('comments').deleteOne({ id: old.id }).catch(() => {}); } comments.set(tid, a);
      if (db) db.collection('comments').insertOne(Object.assign({ tid }, c)).catch((e) => console.log('[db] comment save failed: ' + e.message));
      return sendJson(res, 200, { ok: true, id: c.id, puid: parent ? parent.uid : '' }, true);
    });
  }
  // read-only snapshot for the trading bot, with its own key (SNAPSHOT_KEY), so the bot never holds the admin key
  if (p === '/api/snapshot/xrs-holders') {
    const SK = process.env.SNAPSHOT_KEY || '';
    if (!SK) return sendJson(res, 404, { error: 'not found' }, true);
    if (recent(adminFails, ip, 600e3).length >= 10) return sendJson(res, 429, { error: 'Too many attempts' }, true);
    const ha = crypto.createHash('sha256').update(String(req.headers['x-snapshot-key'] || '')).digest(), hb = crypto.createHash('sha256').update(SK).digest();
    if (!crypto.timingSafeEqual(ha, hb)) { adminFails.get(ip).push(Date.now()); return sendJson(res, 401, { error: 'Wrong key' }, true); }
    xrsSnapshotCsv().then((csv) => { res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store' }); res.end(csv); }).catch((e) => sendJson(res, 502, { error: 'snapshot failed' }, true));
    return;
  }
  // admin routes
  if (!ADMIN_KEY) return sendJson(res, 404, { error: 'not found' }, true);
  if (recent(adminFails, ip, 600e3).length >= 10 || recent(adminFails, '*all', 600e3).length >= 60) return sendJson(res, 429, { error: 'Too many attempts' }, true);
  if (!isAdmin(req)) { adminFails.get(ip).push(Date.now()); adminFails.get('*all').push(Date.now()); return sendJson(res, 401, { error: 'Wrong key' }, true); }

  if (p === '/api/admin/list') {
    return readJson(req, res, 512, () => {
      const pending = Array.from(pendingSoc.values()).sort((a, b) => b.t - a.t).map((e) => Object.assign(tokenInfo(e.id), { proposed: { website: e.website, x: e.x, telegram: e.telegram }, banner: pendingBanner.has(e.id), t: e.t }));
      const list = Array.from(tokens.values()).filter((r) => r.m).sort((a, b) => b.m.created_slot - a.m.created_slot).map((r) => Object.assign(tokenInfo(r.id), { override: socials.get(r.id) || null }));
      return sendJson(res, 200, { pending, boosts: boostsList(), packs: BOOST_PACKS, tokens: list, coins: [{ id: 'xrs', sym: 'XRS', links: xrsLinks(), banner: (overrides.get('xrs') || {}).banner || null }] }, true);
    });
  }
  if (p === '/api/admin/boost') {
    return readJson(req, res, 1024, (b) => {
      const id = String(b.id || '').toLowerCase();
      if (!LP_ID_RE.test(id) || !tokens.get(id) || !tokens.get(id).m) return sendJson(res, 404, { error: 'Unknown token' }, true);
      const mult = Math.round(Number(b.mult)), hours = Number(b.hours);
      if (!(mult >= 1 && mult <= 10000)) return sendJson(res, 400, { error: 'Boost size must be 1 to 10000' }, true);
      if (!(hours >= 1 && hours <= 720)) return sendJson(res, 400, { error: 'Hours must be 1 to 720' }, true);
      const e = { mult, until: Date.now() + Math.round(hours * 3600e3), t: Date.now() };
      const a2 = boosts.get(id) || []; a2.push(e); boosts.set(id, a2);
      if (db) db.collection('boosts').insertOne({ id, mult, until: e.until, t: e.t, d: new Date(e.until) }).catch((x) => console.log('[db] boost save failed: ' + x.message));
      return sendJson(res, 200, { ok: true, boosts: boostsList() }, true);
    });
  }
  if (p === '/api/admin/boost-clear') {
    return readJson(req, res, 512, (b) => {
      const id = String(b.id || '').toLowerCase();
      boosts.delete(id);
      if (db) db.collection('boosts').deleteMany({ id }).catch((x) => console.log('[db] boost clear failed: ' + x.message));
      return sendJson(res, 200, { ok: true, boosts: boostsList() }, true);
    });
  }
  if (p === '/api/admin/stats') return sendJson(res, 200, statsView(), true);
  if (p === '/api/admin/xrs-holders') {
    xrsSnapshotCsv().then((csv) => {
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="xrs-holders-' + new Date().toISOString().slice(0, 10) + '.csv"', 'cache-control': 'no-store' });
      res.end(csv);
    }).catch((e) => sendJson(res, 502, { error: 'snapshot failed: ' + e.message }, true));
    return;
  }
  if (p === '/api/admin/upload') {
    return readJson(req, res, 900 * 1024, (b) => {
      const id = String(b.id || '').toLowerCase();
      const kind = b.kind === 'logo' ? 'logo' : 'banner';
      const rec = tokens.get(id);
      if (id === 'xrs' ? kind !== 'banner' : (!LP_ID_RE.test(id) || !rec || !rec.m)) return sendJson(res, 404, { error: 'Unknown token' }, true);
      const raw = String(b.data || '');
      if (!/^[A-Za-z0-9+\/=]+$/.test(raw)) return sendJson(res, 400, { error: 'bad picture' }, true);
      const buf = Buffer.from(raw, 'base64');
      if (buf.length > 600 * 1024) return sendJson(res, 413, { error: 'Picture is too big' }, true);
      const ct = imgType(buf);
      if (!ct) return sendJson(res, 400, { error: 'Use a JPG, PNG or WebP picture' }, true);
      return sendJson(res, 200, { ok: true, url: saveUpload(id, kind, buf, ct) }, true);
    });
  }
  if (p === '/api/admin/override') {
    return readJson(req, res, 4096, (b) => {
      const id = String(b.id || '').toLowerCase();
      const rec = tokens.get(id);
      if (!LP_ID_RE.test(id) || !rec || !rec.m) return sendJson(res, 404, { error: 'Unknown token' }, true);
      if (b.reset) overrides.delete(id);
      else {
        const o = {};
        const name = cleanText(b.name, 60).trim(); if (name) o.name = name;
        const sym = cleanText(b.sym, 16).trim(); if (sym) o.sym = sym;
        const desc = cleanText(b.desc, 500).trim(); if (desc) o.desc = desc;
        const raw = String(b.img == null ? '' : b.img).trim();
        if (raw) { const im = cleanImg(raw); if (!im) return sendJson(res, 400, { error: 'Logo must be an https:// image link' }, true); o.img = im; }
        const rawB = String(b.banner == null ? '' : b.banner).trim();
        if (rawB) { const bn = cleanImg(rawB); if (!bn) return sendJson(res, 400, { error: 'Banner must be an https:// image link' }, true); o.banner = bn; }
        if (Object.keys(o).length) overrides.set(id, o); else overrides.delete(id);
      }
      if (rec.orig) Object.assign(rec.m, rec.orig);
      rec.m.banner = null;
      applyOverride(rec);
      dbSaveOverride(id);
      return sendJson(res, 200, { ok: true, token: tokenInfo(id) }, true);
    });
  }
  if (p === '/api/admin/set' || p === '/api/admin/approve' || p === '/api/admin/reject' || p === '/api/admin/pending-image') {
    return readJson(req, res, 2048, (b) => {
      const id = String(b.id || '').toLowerCase();
      if (!LP_ID_RE.test(id) && !(id === 'xrs' && p === '/api/admin/set')) return sendJson(res, 400, { error: 'bad id' }, true);
      if (p === '/api/admin/reject') { pendingSoc.delete(id); dbSavePending(id); pendingBanner.delete(id); dbSavePendingBanner(id); return sendJson(res, 200, { ok: true }, true); }
      if (p === '/api/admin/pending-image') { const pb = pendingBanner.get(id); return pb ? sendJson(res, 200, { data: 'data:image/jpeg;base64,' + pb.buf.toString('base64') }, true) : sendJson(res, 404, { error: 'none' }, true); }
      if (p === '/api/admin/approve') {
        const e = pendingSoc.get(id);
        if (!e) return sendJson(res, 404, { error: 'nothing pending' }, true);
        const cur = Object.assign({}, socials.get(id) || {});
        for (const k of SOC_KINDS) if (e[k]) cur[k] = e[k];
        socials.set(id, cur); pendingSoc.delete(id);
        dbSaveSocial(id); dbSavePending(id);
        const pb = pendingBanner.get(id);
        if (pb) { saveUpload(id, 'banner', pb.buf, 'image/jpeg'); pendingBanner.delete(id); dbSavePendingBanner(id); }
        return sendJson(res, 200, { ok: true, links: cur }, true);
      }
      const r = pickLinks(b);
      if (r.error) return sendJson(res, 400, { error: r.error }, true);
      if (id === 'xrs') {
        const rb = String(b.banner == null ? '' : b.banner).trim();
        const bn = rb ? cleanImg(rb) : null;
        if (rb && !bn) return sendJson(res, 400, { error: 'Banner must be an https:// image link' }, true);
        if (bn) overrides.set('xrs', { banner: bn }); else overrides.delete('xrs');
        dbSaveOverride('xrs');
      }
      if (Object.keys(r.links).length) socials.set(id, r.links); else socials.delete(id);
      dbSaveSocial(id);
      return sendJson(res, 200, { ok: true, links: r.links }, true);
    });
  }
  return sendJson(res, 404, { error: 'not found' }, true);
}

// ── Visitor stats ───────────────────────────────────────────────────────────
// No cookies and no personal data kept: a visitor is a one-way hash that changes every day.
const STAT_SALT = crypto.createHash('sha256').update('stats|' + (ADMIN_KEY || process.env.MONGO_URL || 'x')).digest('hex');
const BOT_RE = /bot|crawl|spider|slurp|preview|monitor|uptime|curl|wget|python|node-fetch|axios|headless|scan|check/i;
const statDays = new Map(); // 'YYYY-MM-DD' (UTC) -> { v, u:Set, tok:{}, ref:{}, dirty, tv:Set }
const onlineNow = new Map(); // visitor hash -> last seen ms
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
function statDay(k) {
  let d = statDays.get(k);
  if (!d) { d = { v: 0, u: new Set(), tok: {}, ref: {}, dirty: false, tv: new Set() }; statDays.set(k, d); }
  return d;
}
function statHit(req, kind, id) {
  try {
    const ua = String(req.headers['user-agent'] || '');
    if (!ua || BOT_RE.test(ua)) return;
    const now = Date.now(), k = dayKey(now), d = statDay(k);
    const vis = crypto.createHash('sha256').update(STAT_SALT + k + getIp(req) + ua).digest('hex').slice(0, 12);
    if (d.u.size < 50000) d.u.add(vis);
    onlineNow.set(vis, now);
    if (kind === 'page') {
      d.v++;
      let host = '';
      try { host = new URL(String(req.headers.referer || '')).hostname.replace(/^www\./, '').slice(0, 60); } catch (e) {}
      if (host && host !== String(req.headers.host || '').split(':')[0] && (d.ref[host] || Object.keys(d.ref).length < 100)) d.ref[host] = (d.ref[host] || 0) + 1;
    } else if (kind === 'token') {
      const tk = vis + id;
      if (!d.tv.has(tk) && d.tv.size < 100000 && (d.tok[id] || Object.keys(d.tok).length < 500)) { d.tv.add(tk); d.tok[id] = (d.tok[id] || 0) + 1; }
    }
    d.dirty = true;
  } catch (e) {}
}
function statsSave() {
  if (!db) return;
  for (const [k, d] of statDays) {
    if (!d.dirty) continue;
    d.dirty = false;
    db.collection('stats').updateOne({ _id: k }, { $set: { d: new Date(k + 'T00:00:00Z'), v: d.v, u: Array.from(d.u), tok: d.tok, ref: d.ref } }, { upsert: true }).catch((e) => { d.dirty = true; console.log('[db] stats save failed: ' + e.message); });
  }
}
async function statsLoad() {
  if (!db) return;
  try {
    await db.collection('stats').createIndex({ d: 1 }, { expireAfterSeconds: 95 * 86400 });
    for (const x of await db.collection('stats').find({ d: { $gte: new Date(Date.now() - 40 * 86400e3) } }).toArray()) {
      const d = statDay(x._id);
      d.v = Math.max(d.v, x.v || 0);
      (x.u || []).forEach((h) => d.u.add(h));
      for (const t of Object.keys(x.tok || {})) d.tok[t] = Math.max(d.tok[t] || 0, x.tok[t]);
      for (const r of Object.keys(x.ref || {})) d.ref[r] = Math.max(d.ref[r] || 0, x.ref[r]);
    }
    console.log('[db] stats loaded: ' + statDays.size + ' days');
  } catch (e) { console.log('[db] stats load failed: ' + e.message); }
}
setInterval(statsSave, 60e3).unref();
setInterval(() => { const c = Date.now() - 600e3; for (const [h, t] of onlineNow) if (t < c) onlineNow.delete(h); for (const k of Array.from(statDays.keys())) if (Date.now() - Date.parse(k) > 45 * 86400e3) statDays.delete(k); }, 300e3).unref();
function statsView() {
  const now = Date.now(), days = [];
  for (let i = 29; i >= 0; i--) {
    const k = dayKey(now - i * 86400e3), d = statDays.get(k);
    days.push({ day: k, views: d ? d.v : 0, visitors: d ? d.u.size : 0 });
  }
  const sum = (n, f) => days.slice(-n).reduce((a, x) => a + x[f], 0);
  const tok = {}, ref = {};
  for (const x of days.slice(-7)) { const d = statDays.get(x.day); if (!d) continue; for (const t of Object.keys(d.tok)) tok[t] = (tok[t] || 0) + d.tok[t]; for (const r of Object.keys(d.ref)) ref[r] = (ref[r] || 0) + d.ref[r]; }
  const top = (o, n) => Object.keys(o).sort((a, b) => o[b] - o[a]).slice(0, n);
  return {
    online: Array.from(onlineNow.values()).filter((t) => now - t < 300e3).length,
    today: days[29], yesterday: days[28],
    week: { views: sum(7, 'views'), visitors: sum(7, 'visitors') },
    month: { views: sum(30, 'views'), visitors: sum(30, 'visitors') },
    days,
    topTokens: top(tok, 10).map((id) => { const i = tokenInfo(id); return { id, sym: i.sym, name: i.name, views: tok[id] }; }),
    referrers: top(ref, 8).map((h) => ({ host: h, views: ref[h] })),
    db: !!db,
  };
}

// ── Boosts and community sentiment ──────────────────────────────────────────
// Boosts are granted by the admin (after payment) and rank a token higher in Trending while active.
const BOOST_PACKS = [{ mult: 10, hours: 6, xrs: 10 }, { mult: 30, hours: 6, xrs: 30 }, { mult: 50, hours: 12, xrs: 50 }, { mult: 100, hours: 12, xrs: 100 }, { mult: 500, hours: 24, xrs: 200 }];
const BOOST_WALLET = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(process.env.BOOST_WALLET || '') ? process.env.BOOST_WALLET : '6orU3JEWpEyQTq8cFmMbdyhavMFVF3ohXaEpm9o4EfSb';
const BOOST_CONTACT = /^https:\/\//.test(process.env.BOOST_CONTACT || '') ? process.env.BOOST_CONTACT : 'https://t.me/Gemtools01';
const boosts = new Map(); // token id -> [{ mult, until, t }]
function boostOf(id) {
  const a = boosts.get(id);
  if (!a) return { mult: 0, until: 0 };
  const now = Date.now(), keep = [];
  let mult = 0, until = 0;
  for (const b of a) if (b.until > now) { mult += b.mult; if (b.until > until) until = b.until; keep.push(b); }
  if (keep.length !== a.length) { if (keep.length) boosts.set(id, keep); else boosts.delete(id); }
  return { mult, until };
}
function boostsList() {
  const out = [];
  for (const id of Array.from(boosts.keys())) { const b = boostOf(id); if (b.mult) out.push(Object.assign({ id }, tokenInfo(id), b)); }
  return out.sort((a, b) => b.mult - a.mult);
}

// ── Player comments: posted from the trading bot, only by people who have a bet on that token ──
const comments = new Map();     // token id -> [{ id, uid, name, side, text, t, rep, hid }]
const cmBans = new Set();       // banned commenter ids
const cmPostHits = new Map();   // uid -> [timestamps]
const cmReports = new Set();    // 'ip|comment id', so one visitor reports once
const cmReportHits = new Map();
const CM_BAD = /https?:|www\.|t\.me|@[a-z0-9_]{4,}|\b[a-z0-9-]+\.(?:com|io|xyz|org|net|app|me|co|fun|gg|site|link|ly|info)\b|[1-9A-HJ-NP-Za-km-z]{32,}|[a-z0-9]{1,16}-[a-z0-9]{8,12}/i;
const cmClean = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim();
const cmLikeHits = new Map();
const cmView = (c, me) => ({ id: c.id, name: c.name, side: c.side, text: c.text, t: c.t, likes: (c.lk || []).length, liked: !!me && (c.lk || []).includes(me) });
function cmPublic(id, req) {
  const me = req ? voterId(req) : '', all = (comments.get(id) || []).filter((c) => !c.hid);
  return all.filter((c) => !c.pid).slice(-40).reverse().map((c) => Object.assign(cmView(c, me), { replies: all.filter((r) => r.pid === c.id).slice(0, 30).map((r) => cmView(r, me)) }));
}
// drop replies whose comment no longer exists
function cmPrune() {
  for (const [tid, a] of comments) {
    const ids = new Set(a.map((x) => x.id)), keep = a.filter((x) => !x.pid || ids.has(x.pid));
    if (keep.length !== a.length) {
      if (db) db.collection('comments').deleteMany({ id: { $in: a.filter((x) => !keep.includes(x)).map((x) => x.id) } }).catch(() => {});
      if (keep.length) comments.set(tid, keep); else comments.delete(tid);
    }
  }
}
function cmKey(req, ip) {
  const SK = process.env.SNAPSHOT_KEY || '';
  if (!SK) return 'off';
  if (recent(adminFails, ip, 600e3).length >= 10) return 'limit';
  const ha = crypto.createHash('sha256').update(String(req.headers['x-snapshot-key'] || '')).digest(), hb = crypto.createHash('sha256').update(SK).digest();
  if (!crypto.timingSafeEqual(ha, hb)) { adminFails.get(ip).push(Date.now()); return 'bad'; }
  return 'ok';
}
async function commentsLoad() {
  if (!db) return;
  try {
    for (const x of await db.collection('comments').find({}).sort({ t: 1 }).toArray()) {
      if (!x || typeof x.id !== 'string' || typeof x.tid !== 'string') continue;
      const a = comments.get(x.tid) || []; a.push({ id: x.id, uid: x.uid, name: x.name, side: x.side, text: x.text, t: num(x.t), rep: num(x.rep), hid: !!x.hid, pid: typeof x.pid === 'string' ? x.pid : '', lk: Array.isArray(x.lk) ? x.lk.filter((v) => typeof v === 'string').slice(0, 2000) : [] }); comments.set(x.tid, a);
    }
    for (const b of await db.collection('comment_bans').find({}).toArray()) if (b && typeof b._id === 'string') cmBans.add(b._id);
    console.log('[db] comments loaded: ' + Array.from(comments.values()).reduce((n, a) => n + a.length, 0));
  } catch (e) { console.log('[db] comments load failed: ' + e.message); }
}
const REACTS = ['rocket', 'fire', 'poop', 'flag'];
const votes = new Map();      // token id -> Map(voter hash -> reaction)
const voteDirty = new Set();
const voteHits = new Map();
const voterId = (req) => crypto.createHash('sha256').update(STAT_SALT + 'v|' + getIp(req) + String(req.headers['user-agent'] || '')).digest('hex').slice(0, 16);
function sentiment(id, req) {
  const m = votes.get(id), out = { rocket: 0, fire: 0, poop: 0, flag: 0, mine: null };
  if (m) { for (const r of m.values()) if (out[r] != null) out[r]++; if (req) out.mine = m.get(voterId(req)) || null; }
  return out;
}
async function boostVoteLoad() {
  if (!db) return;
  try {
    await db.collection('boosts').createIndex({ d: 1 }, { expireAfterSeconds: 3 * 86400 });
    for (const x of await db.collection('boosts').find({ until: { $gt: Date.now() } }).toArray()) {
      if (!x || typeof x.id !== 'string') continue;
      const a = boosts.get(x.id) || []; a.push({ mult: num(x.mult), until: num(x.until), t: num(x.t) }); boosts.set(x.id, a);
    }
    console.log('[db] boosts loaded: ' + boosts.size);
  } catch (e) { console.log('[db] boosts load failed: ' + e.message); }
  try {
    for (const x of await db.collection('votes').find({}).toArray()) {
      if (!x || typeof x._id !== 'string' || !x.v) continue;
      const m = new Map(); for (const k of Object.keys(x.v)) if (REACTS.includes(x.v[k])) m.set(k, x.v[k]); votes.set(x._id, m);
    }
    console.log('[db] votes loaded: ' + votes.size);
  } catch (e) { console.log('[db] votes load failed: ' + e.message); }
}
function votesSave() {
  if (!db) return;
  for (const id of Array.from(voteDirty)) {
    voteDirty.delete(id);
    const m = votes.get(id); if (!m) continue;
    db.collection('votes').updateOne({ _id: id }, { $set: { v: Object.fromEntries(m) } }, { upsert: true }).catch((e) => { voteDirty.add(id); console.log('[db] votes save failed: ' + e.message); });
  }
}
setInterval(votesSave, 30e3).unref();
setInterval(() => { const now = Date.now(); for (const [k, a] of voteHits) { const keep = a.filter((t) => now - t < 3600e3); if (keep.length) voteHits.set(k, keep); else voteHits.delete(k); } }, 600e3).unref();

// ── Solana look-up by address (DexScreener for the pair, GeckoTerminal for candles; both free, no key) ──
const SOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DS_BASE = process.env.DS_BASE || 'https://api.dexscreener.com';
const GT_BASE = process.env.GT_BASE || 'https://api.geckoterminal.com';

// GeckoTerminal's free tier allows about 30 requests a minute, so every call to it goes through one queue
// with a gap between calls (and one retry after a 429). GT_GAP_MS=0 turns the gap off for local tests.
const GT_GAP = Number.isFinite(Number(process.env.GT_GAP_MS)) ? Number(process.env.GT_GAP_MS) : 2100;
let gtChain = Promise.resolve(), gtLast = 0, gtQueued = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function gtGet(url, timeout) {
  gtQueued++;
  const run = gtChain.then(async () => {
    const wait = gtLast + GT_GAP - Date.now(); if (wait > 0) await sleep(wait);
    gtLast = Date.now();
    try { return await getJson(url, timeout); }
    catch (e) {
      if (!/HTTP 429/.test(String(e && e.message))) throw e;
      await sleep(GT_GAP ? 3500 : 0); gtLast = Date.now();
      return getJson(url, timeout);
    }
  });
  gtChain = run.then(() => {}, () => {});
  gtChain.then(() => { gtQueued--; });
  return run;
}
const solCache = new Map(), solCandleCache = new Map(), solHits = new Map();
const urlOk = (u, hosts) => { try { const x = new URL(u); return x.protocol === 'https:' && hosts.some((h2) => x.hostname === h2 || x.hostname.endsWith('.' + h2)); } catch (e) { return false; } };
const nz = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
async function solFetchPairs(addr) {
  let pairs = [];
  try { const j = await getJson(DS_BASE + '/latest/dex/tokens/' + addr, 10000); pairs = (j && Array.isArray(j.pairs) ? j.pairs : []).filter((p) => p && p.chainId === 'solana'); } catch (e) { /* try as a pair address */ }
  if (!pairs.length) { try { const j = await getJson(DS_BASE + '/latest/dex/pairs/solana/' + addr, 10000); pairs = (j && Array.isArray(j.pairs) ? j.pairs : []).filter((p) => p && p.chainId === 'solana'); } catch (e) { /* none */ } }
  return pairs;
}
function solShape(addr, pairs) {
  let best = null, bl = -1;
  for (const p of pairs) {
    const own = p.baseToken && p.baseToken.address === addr ? 1 : 0;
    const liq = nz(p.liquidity && p.liquidity.usd) || 0;
    const score = own * 1e15 + liq;
    if (score > bl) { bl = score; best = p; }
  }
  if (!best || !best.baseToken) return null;
  const bt = best.baseToken, info = best.info || {};
  const tx = best.txns || {}, vol = best.volume || {}, chg = best.priceChange || {};
  const win = (k) => ({ buys: num(tx[k] && tx[k].buys), sells: num(tx[k] && tx[k].sells), vol: nz(vol[k]), chg: nz(chg[k]) });
  const links = {};
  for (const w of (Array.isArray(info.websites) ? info.websites : [])) if (w && typeof w.url === 'string' && /^https:\/\//.test(w.url) && !links.web) links.web = w.url.slice(0, 300);
  for (const so of (Array.isArray(info.socials) ? info.socials : [])) {
    if (!so || typeof so.url !== 'string' || !/^https:\/\//.test(so.url)) continue;
    const ty = String(so.type || '').toLowerCase();
    if ((ty === 'twitter' || ty === 'x') && !links.x) links.x = so.url.slice(0, 300);
    if (ty === 'telegram' && !links.tg) links.tg = so.url.slice(0, 300);
  }
  return {
    chain: 'solana', pump: /pump$/.test(String(bt.address || addr)) || /pump/i.test(String(best.dexId || '')), addr: String(bt.address || addr), sym: cleanText(bt.symbol, 24), name: cleanText(bt.name, 60),
    img: urlOk(info.imageUrl, ['dexscreener.com', 'dd.dexscreener.com', 'dexscreener.io']) ? info.imageUrl : null,
    banner: urlOk(info.header, ['dexscreener.com', 'dd.dexscreener.com', 'dexscreener.io']) ? info.header : null,
    price_usd: nz(best.priceUsd), mcap: nz(best.marketCap), fdv: nz(best.fdv), liq: nz(best.liquidity && best.liquidity.usd),
    dex: cleanText(best.dexId, 30), pair: String(best.pairAddress || ''), created: nz(best.pairCreatedAt),
    quote: cleanText(best.quoteToken && best.quoteToken.symbol, 16),
    wins: { '5m': win('m5'), '1h': win('h1'), '6h': win('h6'), '24h': win('h24') },
    links, ds_url: urlOk(best.url, ['dexscreener.com']) ? best.url : null, pairs: pairs.length, t: Date.now(),
  };
}
const GT_TF = { '1m': ['minute', 1], '5m': ['minute', 5], '15m': ['minute', 15], '1h': ['hour', 1], '4h': ['hour', 4], '1d': ['day', 1] };
async function solCandles(pair, tf) {
  const def = GT_TF[tf]; if (!def || !SOL_RE.test(pair)) return [];
  const ck = pair + ':' + tf, hit = solCandleCache.get(ck);
  if (hit && Date.now() - hit.t < 45000) return hit.v;
  let v = [];
  try {
    const j = await gtGet(GT_BASE + '/api/v2/networks/solana/pools/' + pair + '/ohlcv/' + def[0] + '?aggregate=' + def[1] + '&limit=120&currency=usd', 10000);
    const list = j && j.data && j.data.attributes && j.data.attributes.ohlcv_list;
    v = (Array.isArray(list) ? list : []).map((c) => [num(c[0]) * 1000, num(c[1]), num(c[2]), num(c[3]), num(c[4]), num(c[5])]).filter((c) => c[0] > 0 && c[4] > 0).sort((a, b) => a[0] - b[0]);
  } catch (e) { if (hit && hit.v.length) { hit.t = Date.now() - 20000; return hit.v; } return []; }
  if (!v.length && hit && hit.v.length) { hit.t = Date.now() - 20000; return hit.v; }
  if (!v.length) return v;
  solCandleCache.set(ck, { t: Date.now(), v });
  if (solCandleCache.size > 400) solCandleCache.delete(solCandleCache.keys().next().value);
  return v;
}
async function solView(addr) {
  const hit = solCache.get(addr);
  if (hit && Date.now() - hit.t < 20000) return hit.v;
  const pairs = await solFetchPairs(addr);
  const v = pairs.length ? solShape(addr, pairs) : null;
  if (v) { v.candles = await solCandles(v.pair, '15m'); if (!v.candles.length) { await sleep(GT_GAP ? 2500 : 0); v.candles = await solCandles(v.pair, '15m'); } }
  if (v) v.tf = '15m';
  solCache.set(addr, { t: v && v.candles.length ? Date.now() : Date.now() - 15000, v });
  if (solCache.size > 400) solCache.delete(solCache.keys().next().value);
  return v;
}

// ── DexData dex-paid status (server side only; the key never reaches the browser) ──
const DD_BASE = process.env.DD_BASE || 'https://api.dexdata.org';
const DD_KEY = process.env.DEXDATA_API_KEY || '';
const ddCache = new Map();
async function ddPaid(addr) {
  if (!DD_KEY) return null;
  const hit = ddCache.get(addr);
  if (hit && Date.now() - hit.t < (hit.v ? 600e3 : 120e3)) return hit.v;
  let v = null;
  try {
    let j = await getJson(DD_BASE + '/v1/tokens/' + addr + '/paid', 6000, { 'x-api-key': DD_KEY, accept: 'application/json' });
    if (j && j.data && typeof j.data === 'object' && j.paid === undefined) j = j.data;
    if (j && j.paid === true) {
      let at = j.paidAt, ms = null;
      if (typeof at === 'number') ms = at < 1e12 ? at * 1000 : at;
      else if (typeof at === 'string' && at) { const d = Date.parse(at); if (!Number.isNaN(d)) ms = d; }
      v = { paid: true, at: ms, url: urlOk(j.url, ['dexdata.org']) ? j.url : null };
    }
  } catch (e) { v = null; }
  ddCache.set(addr, { t: Date.now(), v });
  if (ddCache.size > 500) ddCache.delete(ddCache.keys().next().value);
  return v;
}

// ── Solana trades + holders ──────────────────────────────────────────────────
const SOL_RPC_ENV = String(process.env.SOL_RPC || '').trim();
const SOL_RPC_OK = /^https?:\/\/[^\s]+$/i.test(SOL_RPC_ENV);
const SOL_RPC = SOL_RPC_OK ? SOL_RPC_ENV : 'https://api.mainnet-beta.solana.com';
const solTradesCache = new Map(), solHoldCache = new Map(), solWalletCache = new Map();
const solRec = new Map();   // mint -> { m: Map(key -> trade) } trades the screener has recorded
const solTrack = new Map(); // mint -> last time someone looked at it
let solRpcErr = null;
function solRecord(addr, list) {
  const rec = solRec.get(addr) || { m: new Map() };
  for (const x of list) { const k = x.s ? x.s + ':' + x.side : x.w + ':' + x.t + ':' + x.usd; if (!rec.m.has(k)) rec.m.set(k, x); }
  if (rec.m.size > 3000) { const keep = Array.from(rec.m.entries()).sort((a, b) => b[1].t - a[1].t).slice(0, 2500); rec.m = new Map(keep); }
  solRec.delete(addr); solRec.set(addr, rec);
  if (solRec.size > 60) solRec.delete(solRec.keys().next().value);
}
const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{60,100}$/;
async function solTrades(addr) {
  solTrack.set(addr, Date.now());
  const hit = solTradesCache.get(addr);
  if (hit && Date.now() - hit.t < 25000) return hit.v;
  const v = await solView(addr);
  if (!v) return null;
  const j = await gtGet(GT_BASE + '/api/v2/networks/solana/pools/' + v.pair + '/trades', 10000);
  const out = [];
  for (const x of (Array.isArray(j && j.data) ? j.data : [])) {
    const a = x && x.attributes; if (!a) continue;
    const side = a.to_token_address === addr ? 'buy' : a.from_token_address === addr ? 'sell' : (a.kind === 'sell' ? 'sell' : 'buy');
    const tok = Number(side === 'buy' ? a.to_token_amount : a.from_token_amount);
    const usd = Number(a.volume_in_usd);
    const t = Date.parse(a.block_timestamp);
    if (!Number.isFinite(t) || !Number.isFinite(usd)) continue;
    const w = SOL_RE.test(String(a.tx_from_address || '')) ? a.tx_from_address : '';
    out.push({ t, side, usd, tok: Number.isFinite(tok) ? tok : null, w, s: SIG_RE.test(String(a.tx_hash || '')) ? a.tx_hash : '' });
  }
  solRecord(addr, out);
  const all = Array.from((solRec.get(addr) || { m: new Map() }).m.values()).sort((p1, p2) => p2.t - p1.t);
  const val = { trades: all.slice(0, 100), sym: v.sym, since: all.length ? all[all.length - 1].t : null };
  solTradesCache.set(addr, { t: Date.now(), v: val });
  if (solTradesCache.size > 300) solTradesCache.delete(solTradesCache.keys().next().value);
  return val;
}
async function solRpc(method, params) {
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 9000);
  try {
    const r = await fetch(SOL_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: ac.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(); if (j.error) throw new Error('rpc ' + (j.error.code || ''));
    solRpcErr = null;
    return j.result;
  } catch (e) {
    // only a short category is kept: the raw message can contain the RPC URL and its key
    const m = String(e && e.message || e);
    solRpcErr = /^HTTP \d{3}/.test(m) ? m.slice(0, 8) : /^rpc/.test(m) ? m.slice(0, 12) : (e && e.name === 'AbortError') ? 'timeout' : 'network error';
    throw e;
  } finally { clearTimeout(timer); }
}
const solHoldInfo = new Map(), solHoldTop = new Map(), solHoldBusy = new Map();
async function solHolders(addr) {
  if (solHoldBusy.has(addr)) return solHoldBusy.get(addr);
  const pr = solHoldersRun(addr).finally(() => { solHoldBusy.delete(addr); });
  solHoldBusy.set(addr, pr);
  return pr;
}
async function solHoldersRun(addr) {
  const v = await solView(addr);
  if (!v) return null;
  const now = Date.now();
  let info = solHoldInfo.get(addr);
  if (!info || now - info.t > 600e3) {
    try {
      const j = await gtGet(GT_BASE + '/api/v2/networks/solana/tokens/' + addr + '/info', 10000);
      const hd = j && j.data && j.data.attributes && j.data.attributes.holders;
      const ni = { t: now, count: null, dist: null };
      if (hd) {
        if (Number.isFinite(Number(hd.count))) ni.count = Number(hd.count);
        const d = hd.distribution_percentage;
        if (d && typeof d === 'object') { const g = (k) => (Number.isFinite(Number(d[k])) ? Number(d[k]) : null); ni.dist = { top10: g('top_10'), t11_20: g('11_20'), t21_30: g('21_30'), t31_40: g('31_40'), rest: g('rest') }; }
      }
      if (ni.count != null || ni.dist) { info = ni; solHoldInfo.set(addr, info); }
    } catch (e) { if (info) info.t = now - 540e3; /* keep the old numbers, retry in a minute */ }
  }
  let top = solHoldTop.get(addr);
  if (!top || now - top.t > 180e3) {
    try {
      const [sup, big] = await Promise.all([solRpc('getTokenSupply', [addr]), solRpc('getTokenLargestAccounts', [addr])]);
      const total = Number(sup && sup.value && sup.value.uiAmount);
      const accs = (big && Array.isArray(big.value) ? big.value : []).slice(0, 20);
      if (total > 0 && accs.length) {
        const infos = await solRpc('getMultipleAccounts', [accs.map((x) => x.address), { encoding: 'jsonParsed' }]);
        const rows = infos && Array.isArray(infos.value) ? infos.value : [];
        const list = [];
        accs.forEach((x, i) => {
          const owner = rows[i] && rows[i].data && rows[i].data.parsed && rows[i].data.parsed.info && rows[i].data.parsed.info.owner;
          const bal = Number(x.uiAmount); if (!(bal >= 0)) return;
          list.push({ a: SOL_RE.test(String(owner || '')) ? owner : x.address, bal, pct: bal / total * 100, usd: v.price_usd != null ? bal * v.price_usd : null });
        });
        if (list.length) { top = { t: now, top: list }; solHoldTop.set(addr, top); }
      }
    } catch (e) { if (top) top.t = now - 120e3; /* keep the old list, retry in a minute */ }
  }
  for (const m of [solHoldInfo, solHoldTop]) if (m.size > 300) m.delete(m.keys().next().value);
  return { count: info ? info.count : null, dist: info ? info.dist : null, top: top ? top.top : [], top_ok: !!(top && top.top.length), sym: v.sym };
}
async function solWallet(addr, owner) {
  const ck = addr + ':' + owner, hit = solWalletCache.get(ck);
  if (hit && Date.now() - hit.t < 20000) return hit.v;
  const v = await solView(addr);
  if (!v) return null;
  const b = { usd: 0, tok: 0, n: 0 }, sl = { usd: 0, tok: 0, n: 0 };
  let since = null;
  const rec = solRec.get(addr);
  if (rec) for (const x of rec.m.values()) {
    if (since == null || x.t < since) since = x.t;
    if (x.w !== owner) continue;
    const o = x.side === 'buy' ? b : sl;
    o.usd += x.usd; o.tok += x.tok || 0; o.n++;
  }
  let bal = null;
  try {
    const r = await solRpc('getTokenAccountsByOwner', [owner, { mint: addr }, { encoding: 'jsonParsed' }]);
    bal = 0;
    for (const a of (r && Array.isArray(r.value) ? r.value : [])) { const n = Number(a && a.account && a.account.data && a.account.data.parsed && a.account.data.parsed.info && a.account.data.parsed.info.tokenAmount && a.account.data.parsed.info.tokenAmount.uiAmount); if (n > 0) bal += n; }
  } catch (e) { bal = null; }
  const balUsd = bal != null && v.price_usd != null ? bal * v.price_usd : null;
  const pnl = b.n > 0 && balUsd != null ? sl.usd + balUsd - b.usd : null;
  const val = { bought: b, sold: sl, balance: bal, balance_usd: balUsd, pnl, since };
  solWalletCache.set(ck, { t: Date.now(), v: val });
  if (solWalletCache.size > 800) solWalletCache.delete(solWalletCache.keys().next().value);
  return val;
}
// ── Solana token + dev info (Pump.fun creator read from the bonding-curve account) ──
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58dec(str) {
  let n = 0n; for (const c of str) { const i = B58.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  const out = []; while (n > 0n) { out.push(Number(n & 255n)); n >>= 8n; }
  let z = 0; while (z < str.length && str[z] === '1') z++;
  return Buffer.from([...new Array(z).fill(0), ...out.reverse()]);
}
function b58enc(buf) {
  let n = 0n; for (const b of buf) n = n * 256n + BigInt(b);
  let s = ''; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  let z = 0; while (z < buf.length && buf[z] === 0) z++;
  return '1'.repeat(z) + s;
}
const ED_P = (1n << 255n) - 19n;
function edPow(b, e) { let r = 1n; b %= ED_P; while (e > 0n) { if (e & 1n) r = r * b % ED_P; b = b * b % ED_P; e >>= 1n; } return r; }
const ED_D = (ED_P - 121665n) * edPow(121666n, ED_P - 2n) % ED_P;
function onCurve(bytes32) {
  const b = Buffer.from(bytes32); b[31] &= 127;
  let y = 0n; for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(b[i]);
  y %= ED_P;
  const y2 = y * y % ED_P, u = (y2 - 1n + ED_P) % ED_P, v = (ED_D * y2 + 1n) % ED_P;
  if (v === 0n) return false;
  const r = u * edPow(v, ED_P - 2n) % ED_P;
  return r === 0n || edPow(r, (ED_P - 1n) / 2n) === 1n;
}
function findPda(seeds, programB58) {
  const prog = b58dec(programB58); if (!prog || prog.length !== 32) return null;
  for (let bump = 255; bump >= 0; bump--) {
    const h = crypto.createHash('sha256').update(Buffer.concat([...seeds, Buffer.from([bump]), prog, Buffer.from('ProgramDerivedAddress')])).digest();
    if (!onCurve(h)) return b58enc(h);
  }
  return null;
}
const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const solDevWho = new Map(), solDevCache = new Map();
async function solCreator(addr) {
  const hit = solDevWho.get(addr);
  if (hit && Date.now() - hit.t < (hit.v ? 24 * 3600e3 : 600e3)) return hit.v;
  let v = null;
  const mint = b58dec(addr);
  const curve = mint && mint.length === 32 ? findPda([Buffer.from('bonding-curve'), mint], PUMP_PROGRAM) : null;
  if (curve) {
    const r = await solRpc('getAccountInfo', [curve, { encoding: 'base64' }]);
    const d = r && r.value && Array.isArray(r.value.data) ? Buffer.from(String(r.value.data[0] || ''), 'base64') : null;
    if (d && d.length >= 81) { const c = d.subarray(49, 81); if (c.some((x) => x !== 0)) v = b58enc(c); }
  }
  solDevWho.set(addr, { t: Date.now(), v });
  if (solDevWho.size > 1500) solDevWho.delete(solDevWho.keys().next().value);
  return v;
}
async function solDev(addr) {
  const hit = solDevCache.get(addr);
  if (hit && Date.now() - hit.t < hit.ttl) return hit.v;
  const v = await solView(addr);
  if (!v) return null;
  const pump = /pump$/.test(addr);
  const out = { pump, dev: null, supply: null, burned_pct: null, dev_bal: null, dev_pct: null, dev_usd: null };
  let ok = true;
  try {
    const s = await solRpc('getTokenSupply', [addr]);
    const n = Number(s && s.value && s.value.uiAmount);
    if (Number.isFinite(n) && n > 0) { out.supply = n; if (pump && n <= 1e9) out.burned_pct = (1e9 - n) / 1e9 * 100; }
  } catch (e) { ok = false; }
  if (pump) {
    try { out.dev = await solCreator(addr); } catch (e) { ok = false; }
    if (out.dev) {
      try {
        const r = await solRpc('getTokenAccountsByOwner', [out.dev, { mint: addr }, { encoding: 'jsonParsed' }]);
        let bal = 0;
        for (const a of (r && Array.isArray(r.value) ? r.value : [])) { const n = Number(a && a.account && a.account.data && a.account.data.parsed && a.account.data.parsed.info && a.account.data.parsed.info.tokenAmount && a.account.data.parsed.info.tokenAmount.uiAmount); if (n > 0) bal += n; }
        out.dev_bal = bal;
        if (out.supply) out.dev_pct = bal / out.supply * 100;
        if (v.price_usd != null) out.dev_usd = bal * v.price_usd;
      } catch (e) { ok = false; }
    }
  }
  solDevCache.set(addr, { t: Date.now(), ttl: ok ? 30000 : 5000, v: out });
  if (solDevCache.size > 400) solDevCache.delete(solDevCache.keys().next().value);
  return out;
}
setInterval(async () => {
  const now = Date.now();
  for (const [a, t] of solTrack) if (now - t > 6 * 3600e3) solTrack.delete(a);
  const list = Array.from(solTrack.entries()).sort((x, y) => y[1] - x[1]).slice(0, 5).map((x) => x[0]);
  for (const a of list) { if (gtQueued > 2) break; try { await solTrades(a); } catch (e) { /* skip */ } }
}, 90e3).unref();
const solListCache = new Map();
function solPools(j) {
  const inc = new Map();
  for (const x of (Array.isArray(j && j.included) ? j.included : [])) if (x && x.type === 'token' && x.attributes) inc.set(x.id, x.attributes);
  const out = [];
  for (const p of (Array.isArray(j && j.data) ? j.data : [])) {
    const a = p && p.attributes; if (!a) continue;
    const bid = p.relationships && p.relationships.base_token && p.relationships.base_token.data && p.relationships.base_token.data.id;
    const ta = inc.get(bid) || {};
    const addr = String(ta.address || String(bid || '').replace(/^solana_/, ''));
    if (!SOL_RE.test(addr)) continue;
    const pc = a.price_change_percentage || {}, vo = a.volume_usd || {};
    out.push({
      addr, sym: cleanText(ta.symbol || String(a.name || '').split(' / ')[0], 24), name: cleanText(ta.name || a.name, 60),
      img: urlOk(ta.image_url, ['geckoterminal.com', 'coingecko.com']) ? ta.image_url : null,
      price_usd: nz(a.base_token_price_usd), mcap: nz(a.market_cap_usd) || nz(a.fdv_usd), liq: nz(a.reserve_in_usd),
      vol24: nz(vo.h24), vol6: nz(vo.h6), chg6h: nz(pc.h6), chg24h: nz(pc.h24), chg1h: nz(pc.h1),
      created: a.pool_created_at ? Date.parse(a.pool_created_at) || null : null,
      pump: /pump$/.test(addr),
    });
  }
  return out;
}
const PUMP_DEXES = (process.env.PUMP_DEX_IDS || 'pump-fun,pumpfun').split(',').map((x) => x.trim()).filter((x) => /^[a-z0-9-]{2,30}$/.test(x));
async function solList(kind) {
  const hit = solListCache.get(kind);
  if (hit && Date.now() - hit.t < 60000) return hit.v;
  let v;
  try {
    let out = [], src = '';
    if (kind === 'pump') {
      // pump.fun launches: the pump.fun pools on GeckoTerminal; if that dex id is not recognised, fall back to new Solana pairs whose token address ends in "pump"
      for (const d of PUMP_DEXES) {
        try { out = solPools(await gtGet(GT_BASE + '/api/v2/networks/solana/dexes/' + d + '/pools?include=base_token&sort=h24_volume_usd_desc&page=1', 12000)); } catch (e) { out = []; }
        if (out.length) { src = d; break; }
      }
      if (!out.length) { out = solPools(await gtGet(GT_BASE + '/api/v2/networks/solana/new_pools?include=base_token&page=1', 12000)).filter((x) => x.pump); src = 'new-pairs-filter'; }
    } else {
      const path = kind === 'new' ? 'new_pools?include=base_token&page=1' : 'trending_pools?include=base_token&duration=6h&page=1';
      out = solPools(await gtGet(GT_BASE + '/api/v2/networks/solana/' + path, 12000));
    }
    v = { kind, tokens: out, src, t: Date.now() };
  } catch (e) { if (hit) return hit.v; throw e; }
  solListCache.set(kind, { t: Date.now(), v });
  return v;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of solHits) { const keep = a.filter((t) => now - t < 60e3); if (keep.length) solHits.set(k, keep); else solHits.delete(k); } }, 120e3).unref();

const server = http.createServer((req, res) => {
  // SECURITY: a malformed request (for example a bad %-escape in decodeURIComponent) must never take the whole site down
  try { handleRequest(req, res); } catch (e) {
    console.log('[request error] ' + (e && e.message));
    try { if (!res.headersSent) { res.writeHead(400, SEC); } res.end(); } catch (e2) {}
  }
});
server.requestTimeout = 30000; server.headersTimeout = 15000; server.keepAliveTimeout = 5000; server.maxHeadersCount = 60;
function handleRequest(req, res) {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400); return res.end(); }
  const p = url.pathname;
  if (req.method === 'POST' && (p === '/api/socials/submit' || p === '/api/vote' || p.startsWith('/api/admin/') || p === '/api/snapshot/xrs-holders' || p.startsWith('/api/comments/'))) return handlePost(req, res, p);
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, SEC); return res.end(); }

  if (p === '/' || p === '/index.html') statHit(req, 'page');
  if (p === '/healthz') return sendJson(res, 200, { ok: true, tokens: tokens.size, updated: updatedAt, trades: tradeSigs.size, trade_scan_slot: tradeScan.last, trade_methods: tradeMethods, tx_types: txTypes, tx_samples: txSample, dev_links: Array.from(devLinks.values()).reduce((n, m) => n + m.size, 0), sol_rpc: SOL_RPC_OK ? 'custom' : SOL_RPC_ENV ? 'invalid (must start with https://)' : 'public', sol_rpc_err: solRpcErr, sol_tracked: solTrack.size, });

  if (p.startsWith('/api/')) {
    const ip = getIp(req);
    if (limited(ip)) return sendJson(res, 429, { error: 'rate limited' });
    if (p === '/api/tokens') {
      statHit(req, 'list');
      const lv = listView();
      let profiles = 0; for (const [tid, r] of tokens) if (r.m && (overrides.has(tid) || socials.has(tid))) profiles++;
      const txTok = lv.reduce((n, t) => n + (Number.isFinite(t.trades24) && t.trades24 > 0 ? t.trades24 : 0), 0);
      const volTok = lv.reduce((n, t) => n + (Number.isFinite(t.vol24) && t.vol24 > 0 ? t.vol24 : 0), 0), volXrs = xrsPoolVol() > 0 ? xrsPoolVol() : 0;
      return sendJson(res, 200, { ready: updatedAt > 0, updated: updatedAt, site: SITE_NAME, bot: BOT_URL, xrsUsd, profiles, boost: { packs: BOOST_PACKS, contact: BOOST_CONTACT, wallet: BOOST_WALLET }, vol24: volTok + volXrs, vol24_tokens: volTok, txns24: txTok + xrsPoolTx24(), txns24_tokens: txTok, txns24_xrs: xrsPoolTx24(), vol24_xrs: xrsPoolVol() != null ? volXrs : null, tokens: lv });
    }
    if (p === '/api/xrs') {
      const v = xrsView(url.searchParams.get('tf'));
      return v ? sendJson(res, 200, v) : sendJson(res, 503, { error: 'no data yet' });
    }
    if (p.startsWith('/api/comments/')) {
      const id = decodeURIComponent(p.slice('/api/comments/'.length)).toLowerCase();
      if (id !== 'xrs' && !(tokens.get(id) && tokens.get(id).m)) return sendJson(res, 404, { error: 'unknown token' }, true);
      return sendJson(res, 200, { comments: cmPublic(id, req) }, true);
    }
    if (p.startsWith('/api/sentiment/')) {
      const id = decodeURIComponent(p.slice('/api/sentiment/'.length)).toLowerCase();
      if (id !== 'xrs' && !(tokens.get(id) && tokens.get(id).m)) return sendJson(res, 404, { error: 'unknown token' }, true);
      return sendJson(res, 200, sentiment(id, req), true);
    }
    if (p.startsWith('/api/trades/')) {
      const id = decodeURIComponent(p.slice('/api/trades/'.length)).toLowerCase();
      if (id !== 'xrs' && !LP_ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });
      return sendJson(res, 200, tradesView(id), true);
    }
    if (p.startsWith('/api/wallet/')) {
      const parts = p.slice('/api/wallet/'.length).split('/');
      const wid = decodeURIComponent(parts[0] || '').toLowerCase(), wa = decodeURIComponent(parts[1] || '');
      if (!LP_ID_RE.test(wid) || !ADDR_RE.test(wa)) return sendJson(res, 400, { error: 'bad request' });
      walletView(wid, wa).then((d) => (d ? sendJson(res, 200, d, true) : sendJson(res, 404, { error: 'not found' }))).catch(() => sendJson(res, 502, { error: 'Wallet data is not available right now' }));
      return;
    }
    if (p === '/api/sol-list') {
      if (recent(solHits, ip, 60e3).length >= 90) return sendJson(res, 429, { error: 'Too many look-ups. Try again in a minute.' }, true);
      solHits.get(ip).push(Date.now());
      solList(['new', 'pump'].includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : 'trending').then((v) => sendJson(res, 200, v, true)).catch(() => sendJson(res, 502, { error: 'Solana data is not available right now' }));
      return;
    }
    if (p.startsWith('/api/sol/')) {
      const parts = p.slice('/api/sol/'.length).split('/');
      const addr = decodeURIComponent(parts[0] || '');
      if (!SOL_RE.test(addr)) return sendJson(res, 400, { error: 'That is not a Solana address' });
      if (recent(solHits, ip, 60e3).length >= 30) return sendJson(res, 429, { error: 'Too many look-ups. Try again in a minute.' }, true);
      solHits.get(ip).push(Date.now());
      if (parts[1] === 'trades') { solTrades(addr).then((d) => (d ? sendJson(res, 200, d, true) : sendJson(res, 404, { error: 'not found' }, true))).catch(() => sendJson(res, 502, { error: 'Trades are not available right now' }, true)); return; }
      if (parts[1] === 'wallet') {
        const owner = decodeURIComponent(parts[2] || '');
        if (!SOL_RE.test(owner)) return sendJson(res, 400, { error: 'That is not a Solana wallet' }, true);
        solWallet(addr, owner).then((d) => (d ? sendJson(res, 200, d, true) : sendJson(res, 404, { error: 'not found' }, true))).catch(() => sendJson(res, 502, { error: 'Wallet details are not available right now' }, true));
        return;
      }
      if (parts[1] === 'dev') { solDev(addr).then((d) => (d ? sendJson(res, 200, d, true) : sendJson(res, 404, { error: 'not found' }, true))).catch(() => sendJson(res, 502, { error: 'Token details are not available right now' }, true)); return; }
      if (parts[1] === 'holders') { solHolders(addr).then((d) => (d ? sendJson(res, 200, d, true) : sendJson(res, 404, { error: 'not found' }, true))).catch(() => sendJson(res, 502, { error: 'Holders are not available right now' }, true)); return; }
      if (parts[1] === 'chart') {
        const tf = url.searchParams.get('tf') || '15m';
        if (!GT_TF[tf]) return sendJson(res, 400, { error: 'bad timeframe' });
        solView(addr).then((v) => (v ? solCandles(v.pair, tf).then((c) => sendJson(res, 200, { candles: c, mc_candles: [], tf, since: c.length ? c[0][0] : null }, true)) : sendJson(res, 404, { error: 'not found' }))).catch(() => sendJson(res, 502, { error: 'Chart not available right now' }));
        return;
      }
      solView(addr).then(async (v) => (v ? sendJson(res, 200, Object.assign({}, v, { dd: await ddPaid(addr) }), true) : sendJson(res, 404, { error: 'No Solana trading pair found for that address' }))).catch(() => sendJson(res, 502, { error: 'Solana data is not available right now' }));
      return;
    }
    if (p.startsWith('/api/holders/')) {
      const id = decodeURIComponent(p.slice('/api/holders/'.length)).toLowerCase();
      if (id !== 'xrs' && !LP_ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });
      holdersView(id, url.searchParams.get('kind')).then((d) => (d ? sendJson(res, 200, d) : sendJson(res, 404, { error: 'not found' }))).catch(() => sendJson(res, 502, { error: 'Holders are not available right now' }));
      return;
    }
    if (p.startsWith('/api/token/')) {
      const id = decodeURIComponent(p.slice('/api/token/'.length)).toLowerCase();
      if (!LP_ID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });
      statHit(req, 'token', id);
      detailView(id, url.searchParams.get('tf'))
        .then((d) => (d ? sendJson(res, 200, d) : sendJson(res, 404, { error: 'not found' })))
        .catch(() => sendJson(res, 500, { error: 'failed' }));
      return;
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  if (p.startsWith('/img/')) {
    const u = uploads.get(p.slice(5));
    if (!u) { res.writeHead(404, SEC); return res.end('Not found'); }
    res.writeHead(200, Object.assign({ 'Content-Type': u.ct, 'Cache-Control': 'public, max-age=31536000, immutable' }, SEC));
    return res.end(u.buf);
  }
  const f = STATIC[p];
  if (f && files[p]) {
    res.writeHead(200, Object.assign({ 'Content-Type': f[1], 'Cache-Control': p.startsWith('/fonts/') ? 'public, max-age=604800' : 'public, max-age=300' }, SEC));
    return res.end(files[p]);
  }
  res.writeHead(404, SEC);
  res.end('Not found');
}

process.on('SIGTERM', () => { try { statsSave(); votesSave(); } catch (e) {} setTimeout(() => process.exit(0), 800); });
process.on('uncaughtException', (e) => console.log('[uncaught] ' + (e && e.message)));
process.on('unhandledRejection', (e) => console.log('[unhandled] ' + (e && e.message)));

(async () => {
  server.listen(PORT, () => console.log('[server] listening on ' + PORT));
  await initDb();
  buybot.init({ tokens, view, getDb: () => db, LP_ID_RE, botUrl: BOT_URL, holdings: walletHoldings, xrsInfo: () => { const x = xrsView('5m'); return x ? { price_usd: x.price_usd, mcap: x.mcap, chg24h: x.chg24h } : null; } }).catch((e) => console.log('[buybot] ' + e.message));
  await statsLoad();
  await boostVoteLoad();
  await commentsLoad();
  loop();
})();
