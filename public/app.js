'use strict';
// All text from the API is inserted with textContent (never innerHTML).

const TABS = [['trending', 'Trending'], ['gems', 'Gem Finder'], ['new', 'New'], ['graduating', 'Graduating'], ['graduated', 'Graduated']];
const GEM_LABEL = { graduating: 'Near graduation', new: 'New launch', buying: 'Buying activity', fresh: 'Fresh graduate' };
const HINTS = {
  trending: 'Most traded in the last 24h (estimated).',
  gems: 'Tokens matching the gem rules: near graduation, new, buying activity, fresh graduates.',
  new: 'Newest launches first.',
  graduating: 'Bonding-curve tokens closest to moving to the DEX.',
  graduated: 'Tokens now trading on the Xeris DEX pool.',
};
let state = { tokens: [], bot: '', xrsUsd: 0, updated: 0, ready: false };
let tab = 'trending';
let query = '';
let openId = null;

function add(el, c) {
  if (c == null || c === false) return;
  if (Array.isArray(c)) c.forEach((x) => add(el, x));
  else el.appendChild(c.nodeType ? c : document.createTextNode(String(c)));
}
function h(tag, attrs) {
  const el = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'on') for (const ev in v) el.addEventListener(ev, v[ev]);
    else el.setAttribute(k, v);
  }
  for (let i = 2; i < arguments.length; i++) add(el, arguments[i]);
  return el;
}
const $ = (s) => document.querySelector(s);

const SUB = '₀₁₂₃₄₅₆₇₈₉';
function fmtPrice(p) {
  if (!(p > 0)) return '$0';
  if (p >= 1) return '$' + p.toLocaleString(undefined, { maximumFractionDigits: 4 });
  if (p >= 0.0001) return '$' + p.toFixed(6).replace(/0+$/, '');
  const m = p.toFixed(20).match(/^0\.(0+)(\d{4})/);
  if (!m) return '$' + p.toExponential(2);
  return '$0.0' + String(m[1].length).split('').map((d) => SUB[+d]).join('') + m[2];
}
function fmtUsd(n) {
  if (!(n > 0)) return '$0';
  if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return '$' + n.toFixed(2);
}
function fmtPct(p) { return p == null ? '—' : (p >= 0 ? '+' : '') + (Math.abs(p) >= 1000 ? Math.round(p).toLocaleString() : p.toFixed(1)) + '%'; }
function pctClass(p) { return p == null ? 'flat' : p > 0.05 ? 'up' : p < -0.05 ? 'down' : 'flat'; }
function fmtAge(hrs) {
  if (hrs == null) return '';
  if (hrs < 1) return Math.max(1, Math.round(hrs * 60)) + 'm';
  if (hrs < 48) { const m = Math.round((hrs % 1) * 60); return Math.floor(hrs) + 'h' + (m ? ' ' + m + 'm' : ''); }
  return Math.floor(hrs / 24) + 'd';
}
const safeImg = (u) => typeof u === 'string' && /^https:\/\//.test(u);

function avatar(t) {
  const a = h('div', { class: 'av' });
  if (safeImg(t.img)) {
    const im = h('img', { src: t.img, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    im.addEventListener('error', () => { im.remove(); a.textContent = (t.sym || '?').slice(0, 1).toUpperCase(); });
    a.appendChild(im);
  } else a.textContent = (t.sym || '?').slice(0, 1).toUpperCase();
  return a;
}
const STATUS = { curve: 'Curve', graduated: 'DEX', finished: 'Finishing' };

function cell(value, label, cls) { return h('div', { class: 'cell' }, h('b', { class: cls || '' }, value), h('span', null, label)); }

function chips(t, withRisk) {
  const c = h('div', { class: 'chips' });
  (t.gem.reasons || []).forEach((r) => c.appendChild(h('span', { class: 'chip' }, GEM_LABEL[r] || r)));
  if (withRisk && t.vesting) c.appendChild(h('span', { class: 'chip risk' }, 'Sell limits'));
  return c.childNodes.length ? c : null;
}

function row(t) {
  const el = h('div', { class: 'row', role: 'button', tabindex: '0' });
  el.appendChild(h('div', { class: 'head' },
    h('div', { class: 'who' }, avatar(t),
      h('div', { class: 'nm' },
        h('div', { class: 'sym' }, t.sym, h('span', { class: 'tag ' + t.status }, STATUS[t.status] || t.status)),
        h('div', { class: 'sub' }, t.name))),
    h('div', { class: 'age' }, fmtAge(t.age_h))));
  el.appendChild(h('div', { class: 'stats' },
    cell(fmtPrice(t.price_usd), 'PRICE'),
    cell(fmtUsd(t.mcap), 'MCAP'),
    cell(fmtUsd(t.vol24), 'VOL 24H'),
    cell(fmtPct(t.chg6h), t.chg6h == null ? 'CHG (SOON)' : '6H', pctClass(t.chg6h))));
  if (t.status === 'curve') {
    const fill = h('i');
    fill.style.width = Math.min(100, Math.max(1, t.progress)) + '%';
    el.appendChild(h('div', { class: 'bar', title: t.progress.toFixed(1) + '% to DEX' }, fill));
  }
  const c = chips(t, true);
  if (c) el.appendChild(c);
  const open = () => openDetail(t.id);
  el.addEventListener('click', open);
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
  return el;
}

function sorted() {
  let a = state.tokens.slice();
  if (tab === 'gems') a = a.filter((t) => t.gem.score >= 30).sort((x, y) => y.gem.score - x.gem.score);
  else if (tab === 'new') a.sort((x, y) => y.created_slot - x.created_slot);
  else if (tab === 'graduating') a = a.filter((t) => t.status === 'curve' && t.progress >= 50).sort((x, y) => y.progress - x.progress);
  else if (tab === 'graduated') a = a.filter((t) => t.status === 'graduated').sort((x, y) => y.mcap - x.mcap);
  else a.sort((x, y) => (y.vol24 - x.vol24) || ((y.trades1h || 0) - (x.trades1h || 0)) || (y.mcap - x.mcap));
  const q = query.trim().toLowerCase();
  if (q) a = state.tokens.filter((t) => t.sym.toLowerCase().includes(q) || t.name.toLowerCase().includes(q) || t.id.includes(q));
  return a;
}

function render() {
  const tabs = $('#tabs');
  tabs.textContent = '';
  TABS.forEach(([k, label]) => {
    tabs.appendChild(h('button', {
      class: 'tab' + (k === 'gems' ? ' gemtab' : '') + (k === tab && !query ? ' on' : ''), type: 'button',
      on: { click: () => { tab = k; query = ''; $('#q').value = ''; render(); } },
    }, k === 'gems' ? '💎 ' + label : label));
  });
  $('#hint').textContent = query ? 'Search results' : HINTS[tab];
  const list = $('#list');
  list.textContent = '';
  if (!state.ready) { list.appendChild(h('div', { class: 'empty' }, 'Loading tokens…')); return; }
  const items = sorted();
  if (!items.length) {
    list.appendChild(h('div', { class: 'empty' }, query ? 'No token matches that search.' : tab === 'gems' ? 'No gems right now. Check back soon.' : 'Nothing here yet.'));
  } else items.forEach((t) => list.appendChild(row(t)));
  $('#xrs').textContent = '';
  if (state.xrsUsd > 0) $('#xrs').append('XRS ', h('b', null, '$' + state.xrsUsd.toFixed(4)));
  $('#upd').textContent = state.updated ? 'Updated ' + new Date(state.updated).toLocaleTimeString() : '';
}

// ── Detail sheet ────────────────────────────────────────────────────────────
function spark(series) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 320 110'); svg.setAttribute('class', 'chart'); svg.setAttribute('preserveAspectRatio', 'none');
  const pts = (series || []).filter((p) => p[1] > 0);
  if (pts.length < 2) {
    const t = document.createElementNS(ns, 'text');
    t.setAttribute('x', '160'); t.setAttribute('y', '60'); t.setAttribute('text-anchor', 'middle'); t.setAttribute('fill', '#8791a7'); t.setAttribute('font-size', '13');
    t.textContent = 'Collecting price history…'; svg.appendChild(t); return svg;
  }
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
  let lo = Infinity, hi = -Infinity;
  pts.forEach((p) => { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); });
  const span = hi - lo || hi || 1;
  const d = pts.map((p, i) => (i ? 'L' : 'M') + (((p[0] - t0) / Math.max(1, t1 - t0)) * 312 + 4).toFixed(1) + ' ' + (100 - ((p[1] - lo) / span) * 86).toFixed(1)).join(' ');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d); path.setAttribute('fill', 'none'); path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke', pts[pts.length - 1][1] >= pts[0][1] ? '#2ee59d' : '#ff4d6a');
  svg.appendChild(path); return svg;
}
function box(label, value, cls) { return h('div', { class: 'box' }, h('span', null, label), h('b', { class: cls || '' }, value)); }

async function openDetail(id) {
  openId = id;
  const m = $('#modal');
  m.hidden = false; m.textContent = '';
  m.appendChild(h('div', { class: 'sheet' }, h('div', { class: 'empty' }, 'Loading…')));
  let t;
  try { const r = await fetch('/api/token/' + encodeURIComponent(id)); if (!r.ok) throw new Error(); t = await r.json(); }
  catch (e) { if (openId === id) { m.textContent = ''; m.appendChild(h('div', { class: 'sheet' }, closeBtn(), h('div', { class: 'empty' }, 'Could not load this token.'))); } return; }
  if (openId !== id) return;
  const sheet = h('div', { class: 'sheet' });
  sheet.appendChild(closeBtn());
  sheet.appendChild(h('div', { class: 'who' }, avatar(t), h('div', { class: 'nm' }, h('h2', null, t.sym), h('div', { class: 'sub' }, t.name))));
  sheet.appendChild(h('div', { class: 'big' }, fmtPrice(t.price_usd)));
  sheet.appendChild(h('div', { class: pctClass(t.chg24h != null ? t.chg24h : t.chg6h) }, (t.chg24h != null ? '24h ' + fmtPct(t.chg24h) : t.chg6h != null ? '6h ' + fmtPct(t.chg6h) : 'Price change appears as history builds')));
  sheet.appendChild(spark(t.series));
  const c = chips(t, true); if (c) sheet.appendChild(c);
  sheet.appendChild(h('div', { class: 'grid2' },
    box('PRICE IN XRS', t.price_xrs.toPrecision(4) + ' XRS'),
    box('MARKET CAP', fmtUsd(t.mcap)),
    box('FULL VALUE', fmtUsd(t.fdv)),
    box('VOLUME 24H (EST.)', fmtUsd(t.vol24)),
    box('TRADES (ALL TIME)', String(t.trades)),
    box('AGE', t.age_h == null ? '—' : fmtAge(t.age_h)),
    box('1H / 6H', fmtPct(t.chg1h) + ' / ' + fmtPct(t.chg6h), pctClass(t.chg6h)),
    box(t.status === 'curve' ? 'CURVE PROGRESS' : 'STATUS', t.status === 'curve' ? t.progress.toFixed(1) + '% (' + Math.round(t.collected).toLocaleString() + ' / ' + Math.round(t.target).toLocaleString() + ' XRS)' : (STATUS[t.status] || t.status))));
  if (t.vesting) sheet.appendChild(h('div', { class: 'desc' }, 'This token has sell limits: at most ' + t.vest_max_sell_pct + '% of a holding can be sold per period.'));
  if (t.desc) sheet.appendChild(h('div', { class: 'desc' }, t.desc));
  const copy = h('button', { class: 'btn ghost', type: 'button' }, 'Copy');
  copy.addEventListener('click', () => { try { navigator.clipboard.writeText(t.id); copy.textContent = 'Copied'; } catch (e) { copy.textContent = 'Select manually'; } });
  sheet.appendChild(h('div', { class: 'ca' }, h('code', null, t.id), copy));
  if (state.bot && /^https:\/\//.test(state.bot)) {
    sheet.appendChild(h('div', { class: 'actions' }, h('a', { class: 'btn', href: state.bot, target: '_blank', rel: 'noopener noreferrer' }, 'Open trading bot')));
    sheet.appendChild(h('div', { class: 'desc' }, 'In the bot, paste the contract address above to trade this token.'));
  }
  m.textContent = ''; m.appendChild(sheet);
}
function closeBtn() { return h('button', { class: 'x', type: 'button', 'aria-label': 'Close', on: { click: closeDetail } }, '×'); }
function closeDetail() { openId = null; const m = $('#modal'); m.hidden = true; m.textContent = ''; }

// ── Data ────────────────────────────────────────────────────────────────────
async function refresh() {
  try {
    const r = await fetch('/api/tokens');
    if (!r.ok) throw new Error();
    const j = await r.json();
    state = { tokens: j.tokens || [], bot: j.bot || '', xrsUsd: j.xrsUsd || 0, updated: j.updated || 0, ready: !!j.ready };
    if (j.site) { $('#site').textContent = j.site; document.title = j.site; }
    render();
  } catch (e) { /* keep showing the last data */ }
}

document.addEventListener('DOMContentLoaded', () => {
  $('#q').addEventListener('input', (e) => { query = e.target.value; render(); });
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeDetail(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDetail(); });
  render();
  refresh();
  setInterval(refresh, 30000);
});
