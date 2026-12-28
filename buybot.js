'use strict';
// Telegram buy alerts.
// Runs inside the screener: it reuses the trades the screener already reads from blocks and long-polls its own
// Telegram bot for commands. Off unless BUYBOT_TOKEN is set. The token is only ever used in the request URL and is never logged.
const TOKEN = process.env.BUYBOT_TOKEN || '';
const API_BASE = process.env.BUYBOT_API_BASE || 'https://api.telegram.org';
const SITE_URL = (process.env.SITE_URL || 'https://gems.gemdexinfo.com').replace(/\/+$/, '');
const EXPLORER_TX = process.env.EXPLORER_TX || 'https://explorer.xerisweb.com/tx/';
const MAX_AGE_MS = Number(process.env.BUYBOT_MAX_AGE_MS) || 3 * 60e3;   // never announce a buy older than this
const MAX_CHATS = 300, MAX_TOKENS = 10, QUEUE_MAX = 15, SPACING_MS = 3000;   // Telegram allows about 20 messages a minute per group
const LOGO_EMOJI = /^\d{5,25}$/.test(process.env.BUYBOT_LOGO_EMOJI || '') ? process.env.BUYBOT_LOGO_EMOJI : '';   // optional Telegram custom emoji id used instead of the green squares
const BANNER_ON = process.env.BUYBOT_BANNER !== 'off';
// two banners: Xeris for XRS buys, GemTools for every token buy
const BANNERS = {
  xeris: process.env.BUYBOT_BANNER_XERIS_URL || (SITE_URL + '/buy-banner-xeris.jpg'),
  gem: process.env.BUYBOT_BANNER_URL || (SITE_URL + '/buy-banner.jpg'),
};
const SIG_RE = /^[A-Za-z0-9]{60,100}$/;

const state = { ctx: null, me: null, armed: false, on: false, offset: 0, bannerId: { xeris: '', gem: '' }, bannerFails: { xeris: 0, gem: 0 } };
const chats = new Map();        // chat id (string) -> { tokens:Set, minUsd:number, q:[], last:number, pause:number }
const seen = new Set();         // signatures already announced

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function fmtUsd(v) {
  v = Number(v) || 0;
  if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return '$' + (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e4) return '$' + (v / 1e3).toFixed(1) + 'K';
  if (v >= 1) return '$' + v.toFixed(2);
  if (v >= 0.01) return '$' + v.toFixed(4);
  if (v > 0) return '$' + v.toPrecision(3);
  return '$0';
}
function fmtNum(v) {
  v = Number(v) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e4) return (v / 1e3).toFixed(1) + 'K';
  if (v >= 1) return v.toFixed(2);
  return v.toPrecision(3);
}
function fmtFull(v) {
  v = Number(v) || 0;
  if (v >= 1000) return Math.round(v).toLocaleString('en-US');
  return v >= 1 ? v.toFixed(2) : v.toPrecision(3);
}
const short = (w) => { w = String(w || ''); return w.length > 12 ? w.slice(0, 4) + '…' + w.slice(-4) : w; };

async function tg(method, body, ms) {
  try {
    const r = await fetch(API_BASE + '/bot' + TOKEN + '/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(ms || 15000),
    });
    return await r.json();
  } catch (e) { return { ok: false, error_code: 0, description: 'network: ' + (e && e.name) }; }
}

function chatCfg(id, create) {
  id = String(id);
  let c = chats.get(id);
  if (!c && create) { c = { tokens: new Set(), minUsd: 0, all: false, banner: '', noBanner: false, q: [], last: 0, pause: 0 }; chats.set(id, c); }
  return c;
}
async function persist(id) {
  const db = state.ctx.getDb && state.ctx.getDb();
  if (!db) return;
  const c = chats.get(String(id));
  try {
    if (!c || (!c.tokens.size && !c.minUsd && !c.all && !c.banner && !c.noBanner)) await db.collection('buybot').deleteOne({ _id: String(id) });
    else await db.collection('buybot').updateOne({ _id: String(id) }, { $set: { tokens: Array.from(c.tokens), minUsd: c.minUsd, all: !!c.all, banner: c.banner || '', noBanner: !!c.noBanner, u: Date.now() } }, { upsert: true });
  } catch (e) { console.log('[buybot] save failed: ' + e.message); }
}
async function load() {
  const db = state.ctx.getDb && state.ctx.getDb();
  if (!db) { console.log('[buybot] no database: chat settings are kept in memory only'); return; }
  try {
    for (const d of await db.collection('buybot').find({}).limit(MAX_CHATS).toArray()) {
      const c = chatCfg(d._id, true);
      for (const t of d.tokens || []) c.tokens.add(String(t));
      c.minUsd = Number(d.minUsd) || 0; c.all = !!d.all; c.banner = String(d.banner || ''); c.noBanner = !!d.noBanner;
    }
    console.log('[buybot] loaded ' + chats.size + ' chats');
  } catch (e) { console.log('[buybot] load failed: ' + e.message); }
}

// ── Sending (queued, spaced, and tolerant of Telegram limits) ─────────────────────────────
function enqueue(id, msg) {
  const c = chats.get(String(id)); if (!c) return;
  c.q.push(msg);
  while (c.q.length > QUEUE_MAX) c.q.shift();
}
async function drain() {
  const now = Date.now();
  for (const [id, c] of chats) {
    if (!c.q.length || now < c.pause || now - c.last < SPACING_MS) continue;
    const msg = c.q.shift(); c.last = now;
    const bn = msg.banner === 'xeris' ? 'xeris' : 'gem';
    const own = !!c.banner;   // this chat set its own banner
    const usePhoto = BANNER_ON && !c.noBanner && (own || state.bannerFails[bn] < 3) && !msg.noPhoto && msg.text.length <= 1000;
    const r = usePhoto
      ? await tg('sendPhoto', { chat_id: id, photo: c.banner || state.bannerId[bn] || BANNERS[bn], caption: msg.text, parse_mode: 'HTML', reply_markup: msg.reply_markup })
      : await tg('sendMessage', { chat_id: id, text: msg.text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: msg.reply_markup });
    if (r && r.ok) {
      if (usePhoto && !own) { state.bannerFails[bn] = 0; const ph = r.result && r.result.photo; if (!state.bannerId[bn] && Array.isArray(ph) && ph.length) state.bannerId[bn] = ph[ph.length - 1].file_id || ''; }
      continue;
    }
    if (usePhoto && r && r.error_code === 400 && !(LOGO_EMOJI && /emoji|entit|parse/i.test(r.description || '') && msg.text.includes('<tg-emoji'))) {
      if (own) { c.banner = ''; persist(id); console.log('[buybot] a chat banner was refused and was cleared'); }
      else { state.bannerFails[bn]++; state.bannerId[bn] = ''; msg.noPhoto = true; } c.q.unshift(msg); c.last = 0;   // the banner could not be sent: post this alert as plain text
      console.log('[buybot] banner was refused (' + String(r.description || '').slice(0, 60) + '), sending text only'); continue;
    }
    const code = r && r.error_code;
    if (code === 400 && LOGO_EMOJI && /emoji|entit|parse/i.test(r.description || '') && msg.text.includes('<tg-emoji')) {
      msg.text = msg.text.replace(/<tg-emoji[^>]*>(.*?)<\/tg-emoji>/g, '$1'); c.q.unshift(msg); c.last = 0;   // the logo emoji is not allowed for this bot: show the plain squares
      console.log('[buybot] custom emoji was refused, using the plain squares'); continue;
    }
    if (code === 429) { c.pause = Date.now() + ((r.parameters && r.parameters.retry_after) || 5) * 1000 + 500; c.q.unshift(msg); }
    else if (code === 403 || (code === 400 && /chat not found/i.test(r.description || ''))) { chats.delete(id); persist(id); console.log('[buybot] removed a chat that blocked the bot'); }
    else if (code === 400 && r.parameters && r.parameters.migrate_to_chat_id) {
      const nid = String(r.parameters.migrate_to_chat_id); chats.delete(id); chats.set(nid, c); persist(id); persist(nid);
    } else console.log('[buybot] send failed: ' + code + ' ' + String((r && r.description) || '').slice(0, 80));
  }
}

// ── The alert ─────────────────────────────────────────────────────────────────────────────
function tier(usd) {
  if (usd >= 10000) return '🐋 Whale buy';
  if (usd >= 2000) return '🦈 Shark buy';
  if (usd >= 500) return '🐬 Dolphin buy';
  if (usd >= 100) return '🐟 Fish buy';
  return '🦐 Shrimp buy';
}
const pctTxt = (p) => '+' + (p >= 100 ? p.toFixed(0) : p >= 1 ? p.toFixed(1) : p.toFixed(2)) + '%';
const chgTxt = (p) => (p >= 0 ? '+' : '') + p.toFixed(1) + '%';
function alertMsg(tr, rec, held) {
  const isXrs = tr.id === 'xrs';
  const m = rec.m || {};
  let v = null;
  try { v = isXrs ? (state.ctx.xrsInfo && state.ctx.xrsInfo()) : state.ctx.view(rec, false); } catch (e) { /* price lines are skipped */ }
  const sym = esc(m.sym || '?');
  const usd = Number(tr.usd) || 0;
  const nb = Math.max(1, Math.min(20, Math.floor(usd / 10)));
  const bars = LOGO_EMOJI ? ('<tg-emoji emoji-id="' + LOGO_EMOJI + '">🟩</tg-emoji>').repeat(nb) : '🟩'.repeat(nb);
  const lines = [
    '🟢 <b>' + (isXrs ? 'XRS BUY' : 'NEW BUY · $' + sym) + '</b>' + (!isXrs && m.name && m.name !== m.sym ? ' (' + esc(m.name) + ')' : ''),
    bars, '',
    isXrs ? '💵 Spent: <b>' + fmtUsd(usd) + '</b> (' + fmtNum(usd) + ' xUSDC)' : '💰 Spent: <b>' + fmtNum(tr.xrs) + ' XRS</b> (' + fmtUsd(usd) + ')',
  ];
  const got = isXrs ? tr.xrs : tr.tok;
  if (got > 0) lines.push('🪙 Got: about <b>' + fmtFull(got) + ' ' + sym + '</b>');
  lines.push(tier(usd));
  if (held != null && held >= 0 && got > 0 && held >= got * 0.5) {
    const prev = held - got;
    lines.push(prev <= Math.max(got * 0.01, 1e-9) ? '🆕 New holder' : '📈 Position ' + pctTxt(got / prev * 100));
    lines.push('💼 Holds: ' + fmtFull(held) + ' ' + sym);
  }
  lines.push('👤 Buyer: <code>' + esc(short(tr.w)) + '</code>', '');
  if (v && v.price_usd > 0) lines.push('💲 Price: ' + fmtUsd(v.price_usd) + (v.chg24h != null && isFinite(v.chg24h) ? ' (24h ' + chgTxt(v.chg24h) + ')' : ''));
  if (v && v.mcap > 0) lines.push('📊 Market cap: ' + fmtUsd(v.mcap));
  lines.push('🏦 ' + (isXrs || m.mode === 'graduated' ? 'Xeris DEX' : 'Xeris Launchpad (bonding curve)'));
  const row1 = [{ text: '📈 Chart', url: SITE_URL + '/#' + (isXrs ? 'xrs' : tr.id) }];
  if (SIG_RE.test(tr.s || '')) row1.push({ text: '🔎 Transaction', url: EXPLORER_TX + tr.s + '?network=mainnet' });
  const kb = [row1];
  if (state.ctx.botUrl) kb.push([{ text: '🤖 Buy with GemBot', url: state.ctx.botUrl }]);
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: kb }, banner: isXrs ? 'xeris' : 'gem' };
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((ok) => setTimeout(() => ok(null), ms))]);
// called by the screener for every confirmed trade it reads from a block
function onBuy(tr) {
  if (!state.on || !state.armed || !tr || tr.side !== 'buy' || !tr.s) return;
  if (Date.now() - tr.t > MAX_AGE_MS || seen.has(tr.s)) return;
  const isXrs = tr.id === 'xrs';
  const rec = isXrs ? { m: { sym: 'XRS', name: 'Xeris', tokenId: 'xrs' } } : state.ctx.tokens.get(tr.id);
  if (!rec || !rec.m) return;
  const targets = [];
  for (const [id, c] of chats) if ((c.all || c.tokens.has(tr.id)) && (Number(tr.usd) || 0) >= c.minUsd) targets.push(id);
  if (!targets.length) return;
  seen.add(tr.s); if (seen.size > 2000) seen.delete(seen.values().next().value);
  (async () => {
    let held = null;
    try { if (state.ctx.holdings) held = await withTimeout(state.ctx.holdings(tr.w, isXrs ? 'xrs' : rec.m.tokenId), 4000); } catch (e) { /* the holdings lines are skipped */ }
    const msg = alertMsg(tr, rec, held);
    for (const id of targets) enqueue(id, msg);
  })().catch((e) => console.log('[buybot] alert failed: ' + e.message));
}

// ── Commands ──────────────────────────────────────────────────────────────────────────────
const HELP = '<b>Gemtools buy alerts</b>\n\nPosts a message here each time someone buys a token you track.\n\n'
  + '/track <code>contract address</code> – start tracking a token\n/untrack <code>contract address</code> – stop\n/list – tokens tracked here\n'
  + '/track <code>xrs</code> – buys of XRS on the Xeris DEX\n/trackall <code>on</code> or <code>off</code> – every launchpad token plus XRS\n'
  + '/minbuy <code>usd</code> – ignore buys below this amount (0 = all)\n/setbanner – use your own picture on alerts (reply to a picture, or send one with this as the caption)\n/resetbanner – back to the default banner\n/banner <code>off</code> or <code>on</code> – hide or show the banner\n\nIn groups, only group admins can change settings.';
async function isAllowed(msg) {
  if (msg.chat.type === 'private') return true;
  const r = await tg('getChatMember', { chat_id: msg.chat.id, user_id: msg.from && msg.from.id });
  const st = r && r.ok && r.result && r.result.status;
  return st === 'creator' || st === 'administrator';
}
const reply = (msg, text) => tg('sendMessage', { chat_id: msg.chat.id, text, parse_mode: 'HTML', disable_web_page_preview: true });
async function handle(msg) {
  if (msg && msg.chat && msg.chat.type === 'private' && Array.isArray(msg.entities)) {
    const ids = msg.entities.filter((e) => e && e.type === 'custom_emoji' && e.custom_emoji_id).map((e) => e.custom_emoji_id);
    if (ids.length) return reply(msg, 'Custom emoji id:\n<code>' + esc(ids[0]) + '</code>\n\nAdd it in Railway as BUYBOT_LOGO_EMOJI.');
  }
  if (!msg || !msg.chat) return;
  const body = typeof msg.text === 'string' ? msg.text : typeof msg.caption === 'string' ? msg.caption : null;   // a picture sent with /setbanner as its caption
  if (body == null || body.length > 400) return;
  const m = /^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/.exec(body.trim());
  if (!m) return;
  if (m[2] && state.me && m[2].toLowerCase() !== String(state.me.username || '').toLowerCase()) return;   // meant for another bot
  const cmd = m[1].toLowerCase(), arg = (m[3] || '').trim().split(/\s+/)[0] || '';
  if (cmd === 'start' || cmd === 'help') return reply(msg, HELP);
  if (!['track', 'untrack', 'list', 'minbuy', 'trackall', 'setbanner', 'resetbanner', 'banner'].includes(cmd)) return;
  if (!(await isAllowed(msg))) return reply(msg, 'Only group admins can do that.');
  const id = String(msg.chat.id);
  if (cmd === 'setbanner' || cmd === 'resetbanner' || cmd === 'banner') {
    if (!chats.has(id) && chats.size >= MAX_CHATS) return reply(msg, 'This bot is full right now. Try again later.');
    const c = chatCfg(id, true);
    if (cmd === 'resetbanner') { c.banner = ''; c.noBanner = false; await persist(id); return reply(msg, 'Back to the default banner.'); }
    if (cmd === 'banner') {
      if (!/^(on|off)$/i.test(arg)) return reply(msg, 'Usage: /banner off  or  /banner on');
      c.noBanner = arg.toLowerCase() === 'off'; await persist(id);
      return reply(msg, c.noBanner ? 'Alerts will be posted without a banner.' : 'Alerts will show the banner again.');
    }
    const ph = (msg.photo && msg.photo.length) ? msg.photo : (msg.reply_to_message && msg.reply_to_message.photo);
    if (!Array.isArray(ph) || !ph.length) return reply(msg, 'Send a picture with /setbanner as its caption, or reply to a picture with /setbanner. A wide image (about 3 to 1, like 1280 by 427) looks best.');
    const fid = String(ph[ph.length - 1].file_id || '');
    const t = await tg('sendPhoto', { chat_id: msg.chat.id, photo: fid, caption: '✅ Banner saved. Buy alerts in this chat will use it. /resetbanner brings back the default.' });
    if (!t || !t.ok) return reply(msg, 'I could not use that picture. Try another one.');
    c.banner = fid; c.noBanner = false; await persist(id);
    return;
  }
  if (cmd === 'list') {
    const c = chats.get(id);
    if (!c || (!c.tokens.size && !c.all)) return reply(msg, 'No tokens tracked here yet. Use /track with a contract address.');
    const rows = Array.from(c.tokens).map((t) => { const r = state.ctx.tokens.get(t); return '• $' + esc(t === 'xrs' ? 'XRS' : r && r.m ? r.m.sym : t) + ' <code>' + esc(t) + '</code>'; });
    return reply(msg, '<b>Tracked here</b>\n' + (c.all ? 'All launchpad tokens and XRS\n' : '') + rows.join('\n') + (c.minUsd ? '\n\nMinimum buy: ' + fmtUsd(c.minUsd) : ''));
  }
  if (cmd === 'minbuy') {
    const n = Number(arg);
    if (!/^\d+(\.\d+)?$/.test(arg) || !(n >= 0) || n > 100000) return reply(msg, 'Usage: /minbuy 5 (a USD amount, 0 for all buys)');
    chatCfg(id, true).minUsd = n; await persist(id);
    return reply(msg, n ? 'Done. Buys under ' + fmtUsd(n) + ' will not be posted.' : 'Done. All buys will be posted.');
  }
  if (cmd === 'trackall') {
    if (!/^(on|off)$/i.test(arg)) return reply(msg, 'Usage: /trackall on  or  /trackall off');
    if (!chats.has(id) && chats.size >= MAX_CHATS) return reply(msg, 'This bot is full right now. Try again later.');
    const c = chatCfg(id, true), on = arg.toLowerCase() === 'on';
    c.all = on;
    let extra = '';
    if (on && !c.minUsd) { c.minUsd = 1; extra = ' Buys under $1 are skipped; change it with /minbuy.'; }
    await persist(id);
    return reply(msg, on ? '✅ Posting every launchpad token buy and XRS buy here.' + extra : 'Stopped. Only the tokens you /track are posted now.');
  }
  const tid = arg.toLowerCase().replace(/^lp_/, '');
  if (cmd !== 'untrack' && tid === 'xrs') {
    if (!chats.has(id) && chats.size >= MAX_CHATS) return reply(msg, 'This bot is full right now. Try again later.');
    chatCfg(id, true).tokens.add('xrs'); await persist(id);
    return reply(msg, '✅ Tracking <b>XRS</b> buys on the Xeris DEX.');
  }
  if (cmd === 'untrack' && tid === 'xrs') {
    const cx = chats.get(id);
    if (!cx || !cx.tokens.delete('xrs')) return reply(msg, 'XRS is not tracked here.');
    await persist(id); return reply(msg, 'Stopped tracking XRS.');
  }
  if (!state.ctx.LP_ID_RE.test(tid)) return reply(msg, 'Send the token contract address, like /track ticker-abc12345');
  const rec = state.ctx.tokens.get(tid);
  if (!rec || !rec.m) return reply(msg, 'I do not know that token yet. Check the address.');
  if (cmd === 'untrack') {
    const c = chats.get(id);
    if (!c || !c.tokens.delete(tid)) return reply(msg, 'That token is not tracked here.');
    await persist(id); return reply(msg, 'Stopped tracking $' + esc(rec.m.sym) + '.');
  }
  if (!chats.has(id) && chats.size >= MAX_CHATS) return reply(msg, 'This bot is full right now. Try again later.');
  const c = chatCfg(id, true);
  if (c.tokens.size >= MAX_TOKENS && !c.tokens.has(tid)) return reply(msg, 'You can track up to ' + MAX_TOKENS + ' tokens per chat. Use /untrack first.');
  c.tokens.add(tid); await persist(id);
  return reply(msg, '✅ Tracking <b>$' + esc(rec.m.sym) + '</b>' + (rec.m.name ? ' (' + esc(rec.m.name) + ')' : '') + '. New buys will be posted here' + (c.minUsd ? ' (minimum ' + fmtUsd(c.minUsd) + ')' : '') + '.');
}

async function pollLoop() {
  for (;;) {
    const r = await tg('getUpdates', { offset: state.offset, timeout: 25, allowed_updates: ['message'] }, 35000);
    if (!r || !r.ok) {
      const code = r && r.error_code;
      if (code === 401) { console.log('[buybot] the bot token was rejected: buy alerts stopped'); state.on = false; return; }
      await new Promise((ok) => setTimeout(ok, code === 409 ? 10000 : 5000));   // 409 = another copy is polling (a redeploy overlap)
      continue;
    }
    for (const u of r.result || []) {
      state.offset = Math.max(state.offset, (u.update_id || 0) + 1);
      try { await handle(u.message); } catch (e) { console.log('[buybot] command error: ' + e.message); }
    }
  }
}

async function init(ctx) {
  state.ctx = ctx;
  if (!TOKEN) { console.log('[buybot] BUYBOT_TOKEN not set: buy alerts are off'); return; }
  const me = await tg('getMe', {});
  if (!me || !me.ok) { console.log('[buybot] could not reach Telegram (' + ((me && me.error_code) || 'network') + '): buy alerts are off'); return; }
  state.me = me.result; state.on = true;
  await load();
  setInterval(() => { drain().catch(() => {}); }, 500).unref();
  pollLoop().catch((e) => console.log('[buybot] poll stopped: ' + e.message));
  console.log('[buybot] on as @' + state.me.username);
}
// the screener calls this once its first block scan has finished, so old trades are never announced
function arm() { state.armed = true; }

module.exports = { init, onBuy, arm };
