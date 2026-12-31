'use strict';
// All text from the API is inserted with textContent (never innerHTML).

const TABS = [['trending', 'Trending'], ['watch', '★ Watchlist'], ['movers', 'Movers'], ['gems', 'Gem Finder'], ['new', 'New'], ['graduating', 'Graduating'], ['graduated', 'Graduated'], ['multi', 'Multicharts']];
const GEM_LABEL = { graduating: 'Near graduation', new: 'New launch', buying: 'Buying activity', fresh: 'Fresh graduate' };
const HINTS = {
  trending: 'Most traded in the last 24h (estimated).',
  gems: 'Tokens matching the gem rules: near graduation, new, buying activity, fresh graduates.',
  new: 'Newest launches first.',
  graduating: 'Bonding-curve tokens closest to moving to the DEX.',
  graduated: 'Tokens now trading on the Xeris DEX pool.',
  watch: 'Tokens you starred. Saved on this device only.',
  movers: 'Biggest price moves, from prices this screener has recorded.',
  multi: 'Watch up to 4 charts at once.',
};
let state = { tokens: [], bot: '', boost: { packs: [], contact: '' }, profiles: 0, vol24: 0, xrsUsd: 0, updated: 0, ready: false };
let tab = 'trending';
let chain = (() => { try { return localStorage.getItem('gem_chain') === 'sol' ? 'sol' : 'xeris'; } catch (e) { return 'xeris'; } })();
let solTab = 'trending', solData = { trending: null, new: null, pump: null }, solBusy = false, solErr = '';
const SOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
let query = '';
let openId = null;
let moverSide = 'gain', moverWin = 'chg24h';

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
function fmtPct(p) { return p == null ? '—' : (p >= 0 ? '+' : '') + (Math.abs(p) >= 100 ? Math.round(p).toLocaleString() : p.toFixed(1)) + '%'; }
function pctClass(p) { return p == null ? 'flat' : p > 0.05 ? 'up' : p < -0.05 ? 'down' : 'flat'; }
function fmtAge(hrs) {
  if (hrs == null) return '';
  if (hrs < 1) return Math.max(1, Math.round(hrs * 60)) + 'm';
  if (hrs < 48) { const m = Math.round((hrs % 1) * 60); return Math.floor(hrs) + 'h' + (m ? ' ' + m + 'm' : ''); }
  return Math.floor(hrs / 24) + 'd';
}
const LOCAL_IMG = /^\/img\/[a-z0-9_-]{3,100}-(?:banner|logo)-\d{10,14}$/i;
const safeImg = (u) => typeof u === 'string' && (/^https:\/\//.test(u) || u === '/xrs.png' || LOCAL_IMG.test(u));

function bannerEl(u) {
  if (!(/^https:\/\//.test(u || '') || LOCAL_IMG.test(u || ''))) return document.createComment('');
  const d = h('div', { class: 'banner' });
  const im = h('img', { src: u, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
  im.addEventListener('error', () => d.remove());
  d.appendChild(im);
  return d;
}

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


// ── Social icons ────────────────────────────────────────────────────────────
const SOC_ICONS = {
  x: ['M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z', true],
  telegram: ['M21.9 4.3L2.7 11.7c-1.3.5-1.3 1.3-.2 1.6l4.9 1.5 1.9 5.8c.2.6.1.8.7.8.5 0 .7-.2 1-.5l2.4-2.3 5 3.7c.9.5 1.6.2 1.8-.9l3.3-15.6c.3-1.4-.5-2-1.6-1.5z', true],
  website: ['M12 2a10 10 0 100 20 10 10 0 000-20zm0 0c2.8 2.7 4 6.2 4 10s-1.2 7.3-4 10c-2.8-2.7-4-6.2-4-10s1.2-7.3 4-10zM2 12h20', false],
};
const SOC_NAMES = { x: 'X (Twitter)', telegram: 'Telegram', website: 'Website' };
function socIcon(kind) {
  const [d, fill] = SOC_ICONS[kind];
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '16'); svg.setAttribute('height', '16');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', d);
  if (fill) path.setAttribute('fill', 'currentColor');
  else { path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'currentColor'); path.setAttribute('stroke-width', '1.8'); path.setAttribute('stroke-linejoin', 'round'); }
  svg.appendChild(path);
  return svg;
}
function socLinks(links) {
  if (!links) return null;
  const box = h('span', { class: 'socs' });
  ['website', 'x', 'telegram'].forEach((k) => {
    const u = links[k];
    if (typeof u !== 'string' || !/^https:\/\//.test(u)) return;
    const a = h('a', { class: 'soc', href: u, target: '_blank', rel: 'noopener noreferrer nofollow', 'aria-label': SOC_NAMES[k], title: SOC_NAMES[k] });
    a.appendChild(socIcon(k));
    a.addEventListener('click', (e) => e.stopPropagation());
    a.addEventListener('keydown', (e) => e.stopPropagation());
    box.appendChild(a);
  });
  return box.childNodes.length ? box : null;
}

function socialForm(t) {
  const wrap = h('div', { class: 'socform' });
  const btn = h('button', { class: 'btn ghost', type: 'button' }, 'Add or update socials');
  btn.addEventListener('click', () => {
    btn.remove();
    const mk = (ph) => h('input', { type: 'text', placeholder: ph, maxlength: '200', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
    const web = mk('Website, e.g. https://mytoken.com'), x = mk('X, e.g. https://x.com/mytoken or @mytoken'), tg = mk('Telegram, e.g. https://t.me/mytoken');
    let bannerData = '';
    const pick = h('input', { type: 'file', accept: 'image/*', hidden: 'hidden' });
    const pickBtn = h('button', { class: 'btn ghost', type: 'button' }, 'Choose banner picture (optional)');
    pickBtn.addEventListener('click', () => pick.click());
    pick.addEventListener('change', () => {
      const file = pick.files && pick.files[0]; pick.value = '';
      if (!file) return;
      const rd = new FileReader();
      rd.onload = () => {
        const im = new Image();
        im.onerror = () => { msg.textContent = 'That file is not a picture this browser can open.'; };
        im.onload = () => {
          const W = 1500, H = 500, c = document.createElement('canvas'); c.width = W; c.height = H;
          const g = c.getContext('2d'); const sc = Math.max(W / im.width, H / im.height);
          g.fillStyle = '#0b0d12'; g.fillRect(0, 0, W, H);
          g.drawImage(im, (W - im.width * sc) / 2, (H - im.height * sc) / 2, im.width * sc, im.height * sc);
          let d = '';
          [0.85, 0.72, 0.6, 0.48].some((q) => { d = c.toDataURL('image/jpeg', q).split(',')[1] || ''; return d.length < 280 * 1024; });
          if (d.length >= 300 * 1024) { msg.textContent = 'Picture is too detailed. Try a simpler one.'; return; }
          bannerData = d; pickBtn.textContent = 'Banner picture ready (tap to change)'; msg.textContent = 'Banner is cropped to a wide 3:1 shape.';
        };
        im.src = rd.result;
      };
      rd.readAsDataURL(file);
    });
    const msg = h('div', { class: 'desc' }, 'Links and banners are reviewed before they appear on the site.');
    const send = h('button', { class: 'btn', type: 'button' }, 'Submit for review');
    send.addEventListener('click', async () => {
      send.disabled = true; msg.textContent = 'Sending…';
      try {
        const r = await fetch('/api/socials/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: t.id, website: web.value, x: x.value, telegram: tg.value, banner: bannerData }) });
        const j = await r.json().catch(() => ({}));
        if (r.ok) { msg.textContent = 'Sent. Your update will show after review.'; [web, x, tg].forEach((i) => { i.value = ''; }); bannerData = ''; pickBtn.textContent = 'Choose banner picture (optional)'; }
        else { msg.textContent = j.error || 'Could not send. Try again.'; send.disabled = false; }
      } catch (e) { msg.textContent = 'Network error. Try again.'; send.disabled = false; }
    });
    wrap.appendChild(web); wrap.appendChild(x); wrap.appendChild(tg); wrap.appendChild(pickBtn); wrap.appendChild(pick); wrap.appendChild(send); wrap.appendChild(msg);
  });
  wrap.appendChild(btn);
  return wrap;
}


// ── Watchlist, multicharts (saved on this device) ───────────────────────────
function lsGet(k) { try { const v = JSON.parse(localStorage.getItem(k) || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 200) : []; } catch (e) { return []; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
const watchGet = () => lsGet('gem_watch');
const watchHas = (id) => watchGet().indexOf(id) >= 0;
function watchToggle(id) { const w = watchGet(), i = w.indexOf(id); if (i >= 0) w.splice(i, 1); else w.push(id); lsSet('gem_watch', w); return i < 0; }
const multiGet = () => lsGet('gem_multi').slice(0, 4);
function starBtn(id) {
  const b = h('button', { class: 'starb' + (watchHas(id) ? ' on' : ''), type: 'button', 'aria-label': 'Add to watchlist', title: 'Watchlist' }, watchHas(id) ? '★' : '☆');
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    const on = watchToggle(id);
    b.textContent = on ? '★' : '☆'; b.className = 'starb' + (on ? ' on' : '');
    if (tab === 'watch') render();
  });
  b.addEventListener('keydown', (e) => e.stopPropagation());
  return b;
}
function fmtLeft(ms) { const m = Math.max(0, Math.round(ms / 60000)); return m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm' : m + 'm'; }

// Player comments: only people with a bet on the token can write one or reply, and they do it in GemBot. Anyone can like.
function commentsBox(id) {
  const wrap = h('div', { class: 'cmbox' }), list = h('div', { class: 'cmlist' });
  const bot = state.bot && /^https:\/\//.test(state.bot) ? String(state.bot).replace(/\/+$/, '') : '';
  const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const one = (c, top) => {
    const rep = h('button', { type: 'button', class: 'cmrep', title: 'Report this comment', 'aria-label': 'Report this comment' }, '⚑');
    rep.addEventListener('click', async () => { rep.disabled = true; try { await post('/api/comments/report', { id: c.id }); rep.textContent = 'Reported'; } catch (e) { rep.disabled = false; } });
    const like = h('button', { type: 'button', class: 'cmlike' + (c.liked ? ' on' : ''), 'aria-label': 'Like' });
    const paintLike = () => { like.textContent = ''; like.className = 'cmlike' + (c.liked ? ' on' : ''); like.append(h('span', null, c.liked ? '♥' : '♡'), h('b', null, String(c.likes || 0))); };
    paintLike();
    let busy = false;
    like.addEventListener('click', async () => { if (busy) return; busy = true; try { const r = await post('/api/comments/like', { id: c.id }); const j = await r.json().catch(() => ({})); if (r.ok) { c.likes = j.likes; c.liked = j.liked; paintLike(); } } catch (e) {} busy = false; });
    const foot = h('div', { class: 'cmf' }, like);
    if (top && bot) foot.appendChild(h('a', { class: 'cmreply', target: '_blank', rel: 'noopener noreferrer', href: bot + '?start=xr_' + id + '_' + c.id }, '↩ Reply'));
    const el = h('div', { class: top ? 'cm' : 'cm cmr' },
      h('div', { class: 'cmh' }, h('b', null, c.name), c.side ? h('span', { class: 'cmside ' + (c.side === 'UP' || c.side === 'YES' ? 'up' : 'dn') }, c.side) : null, h('span', { class: 'cmt' }, fmtAge(Math.max(0, Date.now() - c.t) / 3600e3) + ' ago'), rep),
      h('div', { class: 'cmx' }, c.text), foot);
    if (top && c.replies && c.replies.length) el.appendChild(h('div', { class: 'cmreplies' }, c.replies.map((r) => one(r, false))));
    return el;
  };
  const paint = (items) => {
    list.textContent = '';
    if (!items.length) { list.appendChild(h('div', { class: 'note' }, 'No comments yet. Players who bet on this token can write the first one.')); return; }
    items.forEach((c) => list.appendChild(one(c, true)));
  };
  fetch('/api/comments/' + encodeURIComponent(id)).then((r) => (r.ok ? r.json() : null)).then((j) => { if (j) paint(j.comments || []); }).catch(() => {});
  wrap.append(h('div', { class: 'sl' }, 'Player comments'), list);
  if (bot) wrap.appendChild(h('a', { class: 'btn cmgo', target: '_blank', rel: 'noopener noreferrer', href: bot + '?start=xc_' + id }, '💬 Comment in GemBot'));
  wrap.appendChild(h('div', { class: 'note' }, 'Only players with a bet on this token can comment or reply. Anyone can like. Comments are not advice and are not checked by GEMDEX. Tap ⚑ to report one.'));
  return wrap;
}
function sentimentBox(id) {
  const wrap = h('div', { class: 'sent' }), rowEl = h('div', { class: 'react' }), msg = h('div', { class: 'note' });
  const defs = [['rocket', '🚀', 'To the moon'], ['fire', '🔥', 'Bullish'], ['poop', '💩', 'Bad'], ['flag', '🚩', 'Red flag']];
  const btns = {}; let cur = { rocket: 0, fire: 0, poop: 0, flag: 0, mine: null }, busy = false;
  const paint = () => defs.forEach(([k, e]) => { btns[k].textContent = ''; btns[k].append(h('span', { class: 're' }, e), h('b', null, String(cur[k] || 0))); btns[k].className = 'rbtn' + (cur.mine === k ? ' on' : ''); });
  defs.forEach(([k, , name]) => {
    btns[k] = h('button', { type: 'button', class: 'rbtn', title: name, 'aria-label': name });
    btns[k].addEventListener('click', async () => {
      if (busy) return; busy = true; msg.textContent = '';
      try {
        const r = await fetch('/api/vote', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, r: k }) });
        const j = await r.json().catch(() => ({}));
        if (r.ok) { cur = j; paint(); } else msg.textContent = j.error || 'Could not save your vote.';
      } catch (e) { msg.textContent = 'Network error. Try again.'; }
      busy = false;
    });
    rowEl.appendChild(btns[k]);
  });
  paint();
  fetch('/api/sentiment/' + encodeURIComponent(id)).then((r) => (r.ok ? r.json() : null)).then((j) => { if (j) { cur = j; paint(); } }).catch(() => {});
  wrap.append(h('div', { class: 'sl' }, 'Community sentiment'), rowEl, msg);
  return wrap;
}

function boostBox(t) {
  const wrap = h('div', { class: 'boostw' }), top = h('div', { class: 'actrow' });
  const btn = h('button', { class: 'boostb', type: 'button' }, '⚡ Boost');
  const mc = h('button', { class: 'mcb', type: 'button' }, multiGet().indexOf(t.id) >= 0 ? '✓ In Multicharts' : '＋ Multicharts');
  mc.addEventListener('click', () => {
    const m = multiGet(), i = m.indexOf(t.id);
    if (i >= 0) m.splice(i, 1); else if (m.length >= 4) { mc.textContent = 'Max 4 charts'; return; } else m.push(t.id);
    lsSet('gem_multi', m); mc.textContent = i >= 0 ? '＋ Multicharts' : '✓ In Multicharts';
  });
  top.append(btn, mc);
  const panel = h('div', { class: 'boostp' }); panel.hidden = true;
  const b = state.boost || { packs: [], contact: '' };
  panel.append(h('h3', null, '⚡ Boost ' + t.sym), h('p', null, 'Boosted tokens appear at the top of Trending while the boost lasts. Bigger packs rank higher, and boosts add up.'));
  if (t.boost > 0) panel.append(h('div', { class: 'bnow' }, 'Boosted now: ⚡ ' + t.boost + 'x · ends in ' + fmtLeft(t.boost_until - Date.now())));
  const g = h('div', { class: 'bpacks' });
  (b.packs || []).forEach((p) => g.append(h('div', { class: 'bp' }, h('b', null, '⚡ ' + p.mult + 'x'), h('span', { class: 'bpr' }, p.xrs + ' XRS'), h('span', null, p.hours + ' hours'))));
  panel.append(g);
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(b.wallet || '')) {
    const cp = h('button', { class: 'mini', type: 'button' }, 'Copy');
    cp.addEventListener('click', () => { try { navigator.clipboard.writeText(b.wallet); cp.textContent = 'Copied'; } catch (e) { cp.textContent = 'Select manually'; } });
    panel.append(h('div', { class: 'bwl' }, 'How to pay'), h('p', { class: 'note' }, 'Send the XRS price of your pack to this wallet on the Xeris network:'), h('div', { class: 'bwa' }, h('code', null, b.wallet), cp));
  }
  if (/^https:\/\//.test(b.contact || '')) panel.append(h('a', { class: 'btn', href: b.contact, target: '_blank', rel: 'noopener noreferrer' }, 'Buy a boost on Telegram'), h('p', { class: 'note' }, 'After paying, message us the token symbol, the pack and your transaction link. The boost starts once we confirm your payment.'));
  btn.addEventListener('click', () => { panel.hidden = !panel.hidden; });
  wrap.append(top, panel);
  return wrap;
}

function moversView(list) {
  const bar = h('div', { class: 'mvbar' });
  const seg = (items, cur, set) => { const s = h('div', { class: 'seg' }); items.forEach(([k, l]) => { const b = h('button', { type: 'button', class: k === cur ? 'on' : '' }, l); b.addEventListener('click', () => { set(k); render(); }); s.appendChild(b); }); return s; };
  bar.append(seg([['gain', '▲ Gainers'], ['lose', '▼ Losers']], moverSide, (k) => { moverSide = k; }), seg([['chg1h', '1H'], ['chg6h', '6H'], ['chg24h', '24H']], moverWin, (k) => { moverWin = k; }));
  list.appendChild(bar);
  let a = state.tokens.filter((t) => t[moverWin] != null);
  a = moverSide === 'gain' ? a.filter((t) => t[moverWin] > 0).sort((x, y) => y[moverWin] - x[moverWin]) : a.filter((t) => t[moverWin] < 0).sort((x, y) => x[moverWin] - y[moverWin]);
  a = a.slice(0, 50);
  if (!a.length) list.appendChild(h('div', { class: 'empty' }, 'No ' + (moverSide === 'gain' ? 'gainers' : 'losers') + ' for this period yet. Price changes appear as history builds.'));
  else a.forEach((t) => list.appendChild(row(t)));
}

function multiCell(id) {
  const cell = h('div', { class: 'mcell' }), head = h('div', { class: 'mhead' });
  const t = state.tokens.find((x) => x.id === id);
  const sym = id === 'xrs' ? 'XRS' : t ? t.sym : id.slice(0, 8);
  const price = id === 'xrs' ? '$' + (state.xrsUsd || 0).toFixed(4) : t ? fmtPrice(t.price_usd) : '';
  const op = h('button', { class: 'mini', type: 'button' }, 'Open');
  op.addEventListener('click', () => (id === 'xrs' ? openXrs() : openDetail(id)));
  const rm = h('button', { class: 'mini', type: 'button', 'aria-label': 'Remove chart' }, '✕');
  rm.addEventListener('click', () => { lsSet('gem_multi', multiGet().filter((x) => x !== id)); render(); });
  head.append(h('b', null, sym), h('span', { class: 'mp' }, price), t ? pctSpan(t.chg24h != null ? t.chg24h : t.chg6h) : '', h('span', { class: 'sp' }), op, rm);
  const body = h('div', { class: 'empty' }, 'Loading chart…');
  cell.append(head, body);
  const url = id === 'xrs' ? '/api/xrs' : '/api/token/' + encodeURIComponent(id);
  fetch(url).then((r) => { if (!r.ok) throw new Error(); return r.json(); }).then((j) => {
    if (!cell.isConnected && !body.isConnected) return;
    body.replaceWith(chartBox(url, j.candles, j.mc_candles || [], j.tf || '5m', j.since, !!(j.mc_candles && j.mc_candles.length), !!j.mc_est, id === 'xrs'));
  }).catch(() => { body.textContent = 'Could not load this chart.'; });
  return cell;
}
function multiView(list) {
  const ids = multiGet(), wrap = h('div', { class: 'multi' });
  wrap.dataset.key = ids.join(',');
  const sel = h('select', { class: 'msel' }, h('option', { value: '' }, ids.length >= 4 ? 'Maximum 4 charts' : 'Add a token…'), h('option', { value: 'xrs' }, 'XRS'));
  state.tokens.slice().sort((x, y) => (y.vol24 - x.vol24) || (y.mcap - x.mcap)).forEach((t) => sel.appendChild(h('option', { value: t.id }, t.sym + ' · ' + t.name)));
  sel.disabled = ids.length >= 4;
  sel.addEventListener('change', () => { const v = sel.value, m = multiGet(); if (v && m.indexOf(v) < 0 && m.length < 4) { m.push(v); lsSet('gem_multi', m); render(); } });
  const reload = h('button', { class: 'mini', type: 'button' }, 'Refresh');
  reload.addEventListener('click', () => { list.textContent = ''; multiView(list); });
  wrap.appendChild(h('div', { class: 'mtop' }, sel, reload));
  if (!ids.length) wrap.appendChild(h('div', { class: 'empty' }, 'Pick up to 4 tokens above to watch their charts together. You can also tap "Multicharts" on a token page.'));
  const grid = h('div', { class: 'mgrid' });
  ids.forEach((id) => grid.appendChild(multiCell(id)));
  wrap.appendChild(grid);
  list.appendChild(wrap);
}

function row(t) {
  const el = h('div', { class: 'row', role: 'button', tabindex: '0' });
  el.appendChild(h('div', { class: 'head' },
    h('div', { class: 'who' }, avatar(t),
      h('div', { class: 'nm' },
        h('div', { class: 'sym' }, t.sym, socLinks(t.links), h('span', { class: 'tag ' + t.status }, STATUS[t.status] || t.status), t.boost > 0 ? h('span', { class: 'bchip', title: 'Boosted' }, '⚡ ' + t.boost) : null),
        h('div', { class: 'sub' }, t.name))),
    h('div', { class: 'hr' }, starBtn(t.id), h('div', { class: 'age' }, fmtAge(t.age_h)))));
  el.appendChild(h('div', { class: 'stats' },
    cell(fmtPrice(t.price_usd), 'PRICE'),
    cell(fmtUsd(t.mcap), 'MCAP'),
    cell(fmtUsd(t.vol24), 'VOL 24H'),
    cell(fmtPct(t.chg6h), t.chg6h == null ? 'CHG (SOON)' : '6H', pctClass(t.chg6h))));
  if (t.status === 'curve') {
    const fill = h('i');
    fill.style.width = Math.min(100, Math.max(1, t.progress)) + '%';
    el.appendChild(h('div', { class: 'prog' }, h('span', null, 'Curve progress'), h('b', null, t.progress.toFixed(1) + '%')));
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
  else if (tab === 'watch') { const w = watchGet(); a = a.filter((t) => w.indexOf(t.id) >= 0).sort((x, y) => (y.vol24 - x.vol24) || (y.mcap - x.mcap)); }
  else { a.sort((x, y) => (y.vol24 - x.vol24) || ((y.trades1h || 0) - (x.trades1h || 0)) || (y.mcap - x.mcap)); a.sort((x, y) => (y.boost || 0) - (x.boost || 0)); }
  const q = query.trim().toLowerCase();
  if (q) a = state.tokens.filter((t) => t.sym.toLowerCase().includes(q) || t.name.toLowerCase().includes(q) || t.id.includes(q));
  return a;
}

function render() {
  renderChains();
  if (chain === 'sol') { solRender(); return; }
  $('#q').placeholder = 'Search name, symbol or contract address';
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
  const keepMulti = tab === 'multi' && !query && list.firstChild && list.firstChild.className === 'multi' && list.firstChild.dataset.key === multiGet().join(',');
  if (!keepMulti) list.textContent = '';
  if (!state.ready) { list.appendChild(h('div', { class: 'empty' }, 'Loading tokens…')); return; }
  if (!query && tab === 'multi') { if (!keepMulti) multiView(list); }
  else if (!query && tab === 'movers') moversView(list);
  else {
    const items = sorted();
    if (!items.length) {
      list.appendChild(h('div', { class: 'empty' }, query ? 'No token matches that search.' : tab === 'gems' ? 'No gems right now. Check back soon.' : tab === 'watch' ? 'Your watchlist is empty. Tap the ☆ on any token to add it.' : 'Nothing here yet.'));
    } else items.forEach((t) => list.appendChild(row(t)));
  }
  const pf = $('#profs');
  pf.textContent = '';
  pf.hidden = !state.profiles;
  if (state.profiles) pf.append(h('span', { class: 'pdot' }, '✓'), h('b', null, String(state.profiles)), state.profiles === 1 ? ' token profile updated' : ' token profiles updated');
  $('#xrs').textContent = '';
  if (state.xrsUsd > 0) $('#xrs').append('XRS ', h('b', null, '$' + state.xrsUsd.toFixed(4)));
  const ms = $('#mstat'); ms.textContent = ''; ms.hidden = !(state.ready && (state.vol24 > 0 || state.txns24 > 0));
  if (!ms.hidden) ms.append(
    h('div', { class: 'ms', title: 'XRS/xUSDC pool: ' + (state.vol24_xrs == null ? 'not available' : fmtUsd(state.vol24_xrs)) + ' (reported by the node). Listed tokens: ' + fmtUsd(state.vol24_tokens) + ' (estimated).' }, h('span', null, '24H VOLUME'), h('b', null, fmtUsd(state.vol24))),
    h('div', { class: 'ms', title: 'Last 24 hours: ' + Number(state.txns24_tokens || 0).toLocaleString('en-US') + ' token buys and sells plus ' + Number(state.txns24_xrs || 0).toLocaleString('en-US') + ' XRS/xUSDC pool swaps.' }, h('span', null, '24H TRANSACTIONS'), h('b', null, Number(state.txns24 || 0).toLocaleString())));
  $('#upd').textContent = state.updated ? 'Updated ' + new Date(state.updated).toLocaleTimeString() : '';
}

// ── Detail sheet ────────────────────────────────────────────────────────────
const TF_TABS = [['1m', '1m'], ['5m', '5m'], ['15m', '15m'], ['1h', '1h'], ['4h', '4h'], ['1d', 'D']];
const SVGNS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs) { const e = document.createElementNS(SVGNS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; }
function fmtTime(t, tf) {
  const d = new Date(t);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dm = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return (tf === '1d') ? dm : (tf === '4h' || tf === '1h') ? dm + ' ' + hm : hm;
}

// Candlestick / line chart with volume bars. Drag to move, pinch or scroll to zoom,
// tap to read a candle, double-tap to reset.
function drawChart(holder, tip, candles, tf, opts) {
  const cs = (candles || []).map((c) => [c[0], c[1], c[2], c[3], c[4], c[5]]).filter((c) => c[4] > 0);
  const W = 360, H = 250, L = 6, R = 62, T = 14, VB = 38, B = 22;
  const plotW = W - L - R, priceBottom = H - B - VB - 6;
  const key = tf + (opts.line ? 'l' : 'c') + (opts.mcap ? 'm' : 'p');
  const prev = holder._view && holder._view.key === key ? holder._view : null;
  const view = prev || { key, want: Math.max(40, Math.min(cs.length, 100)), end: cs.length, live: true };
  holder._view = view;
  view.want = Math.max(10, Math.min(Math.max(cs.length, 40), view.want));
  if (view.live || view.end > cs.length) view.end = cs.length;
  view.end = Math.max(Math.min(8, cs.length), Math.min(cs.length, view.end));
  const fmtV = opts.mcap ? fmtUsd : fmtPrice;
  holder.textContent = '';
  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'chart' });
  holder.appendChild(svg);
  if (cs.length < 1) {
    const t = svgEl('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', fill: '#8791a7', 'font-size': '13' });
    t.textContent = 'Candles build as prices are recorded'; svg.appendChild(t);
    tip.textContent = ''; return;
  }
  const UP = '#20e3d2', DN = '#e8279f';
  let vis = [], x0 = L, slotW = plotW / view.want, bodyW = 2, lo = 0, hi = 1, span = 1, lastC = cs[cs.length - 1];
  const CX = (i) => x0 + i * slotW + slotW / 2;
  const Y = (v) => T + (1 - (v - lo) / span) * (priceBottom - T);
  let vl = null;
  const show = (c) => {
    const ch = ((c[4] / c[1] - 1) * 100) || 0;
    tip.textContent = fmtTime(c[0], tf) + '  O ' + fmtV(c[1]) + '  H ' + fmtV(c[2]) + '  L ' + fmtV(c[3]) + '  C ' + fmtV(c[4]) + '  ';
    const cs2 = document.createElement('span'); cs2.className = ch > 0.005 ? 'up' : ch < -0.005 ? 'down' : 'flat'; cs2.textContent = (ch >= 0 ? '+' : '') + ch.toFixed(2) + '%';
    tip.appendChild(cs2); tip.appendChild(document.createTextNode('  ' + (opts.volUsd ? 'Vol ' + fmtUsd(c[5]) : 'Trades ' + c[5])));
  };
  const showLast = () => { if (vl) vl.setAttribute('visibility', 'hidden'); show(vis[vis.length - 1] || lastC); };

  function render() {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    vis = cs.slice(Math.max(0, view.end - view.want), view.end);
    const slots = view.want;
    slotW = plotW / slots; bodyW = Math.max(1.5, slotW * 0.62);
    x0 = L + (slots - vis.length) * slotW; // right-aligned
    lo = Infinity; hi = -Infinity; let vmax = 0;
    vis.forEach((c) => { lo = Math.min(lo, opts.line ? c[4] : c[3]); hi = Math.max(hi, opts.line ? c[4] : c[2]); vmax = Math.max(vmax, c[5]); });
    span = hi - lo;
    if (!(span > 0)) { span = hi * 0.04; lo = hi - span / 2; }
    lo -= span * 0.06; hi += span * 0.06; span = hi - lo;
    for (let i = 0; i < 4; i++) {
      const v = lo + span * (i / 3), y = Y(v);
      svg.appendChild(svgEl('line', { x1: L, x2: W - R, y1: y, y2: y, stroke: 'rgba(130,160,255,.11)', 'stroke-width': '0.8', 'stroke-dasharray': '1.5 3.5' }));
      const tx = svgEl('text', { x: W - R + 4, y: y + 3, fill: '#b4c2e8', 'font-size': '10', 'font-weight': '600' }); tx.textContent = fmtV(v); svg.appendChild(tx);
    }
    vis.forEach((c, i) => {
      if (!vmax || !c[5]) return;
      const hh = Math.max(1.5, (c[5] / vmax) * (VB - 4));
      svg.appendChild(svgEl('rect', { x: CX(i) - bodyW / 2, y: H - B - hh, width: bodyW, height: hh, fill: c[4] >= c[1] ? UP : DN, opacity: '0.45' }));
    });
    if (opts.line) {
      const d = vis.map((c, i) => (i ? 'L' : 'M') + CX(i).toFixed(1) + ' ' + Y(c[4]).toFixed(1)).join(' ');
      const up = vis[vis.length - 1][4] >= vis[0][4], col = up ? UP : DN;
      const defs = svgEl('defs', {});
      const g = svgEl('linearGradient', { id: 'gfill', x1: '0', y1: '0', x2: '0', y2: '1' });
      g.appendChild(svgEl('stop', { offset: '0', 'stop-color': col, 'stop-opacity': '0.3' }));
      g.appendChild(svgEl('stop', { offset: '1', 'stop-color': col, 'stop-opacity': '0' }));
      defs.appendChild(g); svg.appendChild(defs);
      svg.appendChild(svgEl('path', { d: d + ' L' + CX(vis.length - 1).toFixed(1) + ' ' + priceBottom + ' L' + CX(0).toFixed(1) + ' ' + priceBottom + ' Z', fill: 'url(#gfill)' }));
      svg.appendChild(svgEl('path', { d, fill: 'none', stroke: col, 'stroke-width': '2', 'stroke-linejoin': 'round' }));
    } else {
      vis.forEach((c, i) => {
        const col = c[4] >= c[1] ? UP : DN, x = CX(i);
        svg.appendChild(svgEl('line', { x1: x, x2: x, y1: Y(c[2]), y2: Y(c[3]), stroke: col, 'stroke-width': '0.7', 'stroke-linecap': 'round' }));
        const yo = Y(c[1]), yc = Y(c[4]);
        svg.appendChild(svgEl('rect', { x: x - bodyW / 2, y: Math.min(yo, yc), width: bodyW, height: Math.max(0.9, Math.abs(yc - yo)), fill: col }));
      });
      // high and low marks, like a pro terminal
      let ih = 0, il = 0;
      vis.forEach((c, i) => { if (c[2] > vis[ih][2]) ih = i; if (c[3] < vis[il][3]) il = i; });
      const mark = (i, val, y, hi2) => {
        const x = CX(i), anc = x < L + 34 ? 'start' : x > W - R - 34 ? 'end' : 'middle', col2 = hi2 ? UP : DN;
        const tx = svgEl('text', { x, y: hi2 ? y - 9 : y + 15, fill: col2, 'font-size': '9', 'font-weight': '700', 'text-anchor': anc }); tx.textContent = fmtV(val); svg.appendChild(tx);
        const ay = hi2 ? y - 6 : y + 6, d = hi2 ? 'M' + (x - 2.4) + ' ' + ay + 'L' + (x + 2.4) + ' ' + ay + 'L' + x + ' ' + (ay + 3.4) + 'Z' : 'M' + (x - 2.4) + ' ' + ay + 'L' + (x + 2.4) + ' ' + ay + 'L' + x + ' ' + (ay - 3.4) + 'Z';
        svg.appendChild(svgEl('path', { d, fill: col2 }));
      };
      if (vis.length > 3) { mark(ih, vis[ih][2], Y(vis[ih][2]), true); if (il !== ih) mark(il, vis[il][3], Y(vis[il][3]), false); }
    }
    // price tag follows the newest visible candle
    const edge = vis[vis.length - 1], ly = Y(edge[4]), lcol = edge[4] >= edge[1] ? UP : DN;
    svg.appendChild(svgEl('line', { x1: L, x2: W - R, y1: ly, y2: ly, stroke: lcol, 'stroke-width': '1', 'stroke-dasharray': '3 3' }));
    svg.appendChild(svgEl('rect', { x: W - R + 1, y: ly - 7, width: R - 2, height: 14, rx: '3', fill: lcol }));
    const lt = svgEl('text', { x: W - R + 4, y: ly + 3, fill: '#06080d', 'font-size': '10', 'font-weight': '700' }); lt.textContent = fmtV(edge[4]); svg.appendChild(lt);
    [0, Math.floor(vis.length / 2), vis.length - 1].forEach((i, n) => {
      const tx = svgEl('text', { x: CX(i), y: H - 6, fill: '#b4c2e8', 'font-size': '10', 'font-weight': '600', 'text-anchor': n === 0 ? 'start' : n === 2 ? 'end' : 'middle' });
      tx.textContent = fmtTime(vis[i][0], tf); svg.appendChild(tx);
    });
    const wm = svgEl('text', { x: L + 6, y: H - B - 5, fill: '#8fa6df', 'font-size': '7', 'font-weight': '700', opacity: '.55' }); wm.textContent = 'GEMDEX · ' + tf + ' · gems.gemdexinfo.com'; svg.appendChild(wm);
    vl = svgEl('line', { y1: T, y2: H - B, stroke: '#8791a7', 'stroke-width': '1', visibility: 'hidden' });
    svg.appendChild(vl);
    holder.classList.toggle('moved', !view.live || view.want !== Math.max(40, Math.min(cs.length, 100)));
  }
  const at = (clientX) => {
    const r = svg.getBoundingClientRect();
    const x = ((clientX - r.left) / Math.max(1, r.width)) * W;
    let i = Math.round((x - x0 - slotW / 2) / slotW);
    i = Math.max(0, Math.min(vis.length - 1, i));
    vl.setAttribute('x1', CX(i)); vl.setAttribute('x2', CX(i)); vl.setAttribute('visibility', 'visible');
    show(vis[i]);
  };
  const pxPerSlot = () => (svg.getBoundingClientRect().width / W) * slotW;
  const reset = () => { view.want = Math.max(40, Math.min(cs.length, 100)); view.end = cs.length; view.live = true; render(); showLast(); };
  const zoom = (f, cx) => {
    const nw = Math.max(10, Math.min(Math.max(cs.length, 40), Math.round(view.want * f)));
    if (nw === view.want) return;
    view.want = nw; render(); showLast();
  };
  const ptrs = new Map();
  let drag = null, pinch = 0, lastTap = 0;
  svg.addEventListener('pointerdown', (e) => {
    try { svg.setPointerCapture(e.pointerId); } catch (x) { /* ignore */ }
    ptrs.set(e.pointerId, e.clientX);
    if (ptrs.size === 2) { const v = [...ptrs.values()]; pinch = Math.abs(v[0] - v[1]); drag = null; return; }
    drag = { x: e.clientX, end: view.end, moved: false, t: Date.now() };
  });
  svg.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) { if (e.pointerType === 'mouse') at(e.clientX); return; }
    ptrs.set(e.pointerId, e.clientX);
    if (ptrs.size === 2) {
      const v = [...ptrs.values()], d = Math.abs(v[0] - v[1]);
      if (pinch > 0 && d > 0) { const f = pinch / d; if (Math.abs(f - 1) > 0.04) { zoom(f); pinch = d; } }
      return;
    }
    if (!drag) return;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < 5) return;
    drag.moved = true;
    const ne = Math.max(Math.min(8, cs.length), Math.min(cs.length, Math.round(drag.end - dx / Math.max(1, pxPerSlot()))));
    if (ne !== view.end) { view.end = ne; view.live = ne >= cs.length; render(); showLast(); }
  });
  const up = (e) => {
    const wasDrag = drag && drag.moved;
    ptrs.delete(e.pointerId);
    if (ptrs.size < 2) pinch = 0;
    if (drag && !wasDrag && ptrs.size === 0) {
      const now = Date.now();
      if (now - lastTap < 320) { reset(); lastTap = 0; } else { lastTap = now; at(e.clientX); }
    }
    if (ptrs.size === 0) drag = null;
  };
  svg.addEventListener('pointerup', up);
  svg.addEventListener('pointercancel', (e) => { ptrs.delete(e.pointerId); drag = null; pinch = 0; });
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') showLast(); });
  svg.addEventListener('wheel', (e) => { e.preventDefault(); if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) { const ne = Math.max(Math.min(8, cs.length), Math.min(cs.length, view.end + Math.sign(e.deltaX || e.deltaY) * 3)); view.end = ne; view.live = ne >= cs.length; render(); showLast(); } else zoom(e.deltaY > 0 ? 1.15 : 1 / 1.15); }, { passive: false });
  render(); showLast();
}

function chartBox(url, candles, mcCandles, tf0, since, canMcap, mcEst, volUsd) {
  const wrap = h('div', { class: 'chartbox' });
  const tip = h('div', { class: 'tip' });
  const holder = h('div', { class: 'chartholder' });
  const st = { tf: tf0, line: false, mcap: false, candles, mcCandles, volUsd };
  const note = h('div', { class: 'note' });
  const setNote = (t) => { note.textContent = t ? 'Prices recorded since ' + new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + '. History grows over time.' + (mcEst && st.mcap ? ' Older market cap points are estimated.' : '') : ''; };
  let lastSince = since;
  setNote(since);
  const redraw = () => drawChart(holder, tip, st.mcap ? st.mcCandles : st.candles, st.tf, st);
  const tfRow = h('div', { class: 'rng' });
  const optRow = h('div', { class: 'rng opt' });
  const tfBtn = {};
  const markTf = () => TF_TABS.forEach(([key]) => { tfBtn[key].className = 'rb' + (key === st.tf ? ' on' : ''); });
  TF_TABS.forEach(([key, label]) => {
    const b = h('button', { type: 'button', class: 'rb' }, label);
    b.addEventListener('click', async () => {
      st.tf = key; markTf();
      try {
        const r = await fetch(url + '?tf=' + key);
        if (!r.ok) throw new Error();
        const j = await r.json();
        if (st.tf === key) { st.candles = j.candles; st.mcCandles = j.mc_candles || []; lastSince = j.since; setNote(j.since); redraw(); }
      } catch (e) { /* keep current chart */ }
    });
    tfBtn[key] = b; tfRow.appendChild(b);
  });
  const mkToggle = (label, key, onVal, offVal) => {
    const b = h('button', { type: 'button', class: 'rb' }, offVal);
    b.addEventListener('click', () => { st[key] = !st[key]; b.textContent = st[key] ? onVal : offVal; setNote(lastSince); redraw(); });
    optRow.appendChild(b);
  };
  mkToggle('type', 'line', 'Line', 'Candles');
  if (canMcap) mkToggle('unit', 'mcap', 'MCap', 'Price');
  wrap.appendChild(tfRow); wrap.appendChild(optRow); wrap.appendChild(tip); wrap.appendChild(holder); wrap.appendChild(h('div', { class: 'chint' }, 'Drag to move · pinch or scroll to zoom · tap a candle to read it · double-tap to reset')); wrap.appendChild(note);
  markTf(); redraw();
  return wrap;
}

function pctSpan(p) { return h('span', { class: pctClass(p) }, fmtPct(p)); }
function box(label, value, cls) { const b = h('b', { class: Array.isArray(value) ? '' : (cls || '') }); (Array.isArray(value) ? value : [value]).forEach((v) => b.appendChild(typeof v === 'string' ? document.createTextNode(v) : v)); return h('div', { class: 'box' }, h('span', null, label), b); }

function setHash(v) { try { history.replaceState(null, '', v ? '#' + v : location.pathname + location.search); } catch (e) {} }
async function openDetail(id) {
  openId = id; setHash(id);
  const m = $('#modal');
  m.hidden = false; m.textContent = '';
  m.appendChild(h('div', { class: 'sheet' }, h('div', { class: 'empty' }, 'Loading…')));
  let t;
  try { const r = await fetch('/api/token/' + encodeURIComponent(id)); if (!r.ok) throw new Error(); t = await r.json(); }
  catch (e) { if (openId === id) { m.textContent = ''; m.appendChild(h('div', { class: 'sheet' }, closeBtn(), h('div', { class: 'empty' }, 'Could not load this token.'))); } return; }
  if (openId !== id) return;
  const sheet = h('div', { class: 'sheet' });
  sheet.appendChild(closeBtn());
  sheet.appendChild(bannerEl(t.banner));
  sheet.appendChild(h('div', { class: 'who' }, avatar(t), h('div', { class: 'nm' }, h('div', { class: 'symline' }, h('h2', null, t.sym), socLinks(t.links), t.boost > 0 ? h('span', { class: 'bchip' }, '⚡ ' + t.boost) : null), h('div', { class: 'sub' }, t.name)), starBtn(t.id)));
  sheet.appendChild(h('div', { class: 'big' }, fmtPrice(t.price_usd)));
  sheet.appendChild(h('div', { class: pctClass(t.chg24h != null ? t.chg24h : t.chg6h) }, (t.chg24h != null ? '24h ' + fmtPct(t.chg24h) : t.chg6h != null ? '6h ' + fmtPct(t.chg6h) : 'Price change appears as history builds')));
  sheet.appendChild(chartBox('/api/token/' + encodeURIComponent(t.id), t.candles, t.mc_candles || [], t.tf || '5m', t.since, !!(t.mc_candles && t.mc_candles.length), !!t.mc_est));
  const c = chips(t, true); if (c) sheet.appendChild(c);
  sheet.appendChild(h('div', { class: 'grid2' },
    box('PRICE IN XRS', t.price_xrs.toPrecision(4) + ' XRS'),
    box('MARKET CAP', fmtUsd(t.mcap)),
    box('LIQUIDITY', fmtUsd(t.liq)),
    box('VOLUME 24H (EST.)', fmtUsd(t.vol24)),
    box('TRADES (ALL TIME)', String(t.trades)),
    box('AGE', t.age_h == null ? '—' : fmtAge(t.age_h)),
    box('1H / 6H', [pctSpan(t.chg1h), ' / ', pctSpan(t.chg6h)]),
    box(t.status === 'curve' ? 'CURVE PROGRESS' : 'STATUS', t.status === 'curve' ? t.progress.toFixed(1) + '% (' + Math.round(Math.max(0, t.target - t.collected)).toLocaleString() + ' XRS to DEX)' : (STATUS[t.status] || t.status))));
  const actEl = activityBox(t); if (actEl) sheet.appendChild(actEl);
  if (t.ath) {
    const a = t.ath, ago = (ms) => (ms ? fmtAge(Math.max(0, Date.now() - ms) / 3600e3) + ' ago' : '—');
    sheet.appendChild(h('div', { class: 'grid2' },
      box('ATH PRICE', fmtPrice(a.price)),
      box('DOWN FROM ATH', ['Price ', pctSpan(a.down_pct), ' · MCap ', pctSpan(a.down_mc_pct)]),
      box('ATH MARKET CAP', fmtUsd(a.mcap)),
      box('ATH REACHED', ago(a.t))));
    sheet.appendChild(h('div', { class: 'note' }, 'ATH is the highest price this screener has recorded. On a curve, market cap is tokens sold times price, so it can fall much more than the price when tokens are sold back' + (t.since ? ' (since ' + new Date(t.since).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ')' : '') + '.'));
  }
  const ic = infoCard(t); if (ic) sheet.appendChild(ic);
  sheet.appendChild(holdersBox(t, t.sym, true));
  if (t.vesting) sheet.appendChild(h('div', { class: 'desc' }, 'This token has sell limits: at most ' + t.vest_max_sell_pct + '% of a holding can be sold per period.'));
  if (t.desc) sheet.appendChild(h('div', { class: 'desc' }, t.desc));
  const copy = h('button', { class: 'btn ghost', type: 'button' }, 'Copy');
  copy.addEventListener('click', () => { try { navigator.clipboard.writeText(t.id); copy.textContent = 'Copied'; } catch (e) { copy.textContent = 'Select manually'; } });
  sheet.appendChild(h('div', { class: 'ca' }, h('code', null, t.id), copy));
  const tb = tradeBox(t); if (tb) sheet.appendChild(tb);
  if (state.bot && /^https:\/\//.test(state.bot)) {
    sheet.appendChild(h('div', { class: 'actions' }, h('a', { class: 'btn', href: state.bot, target: '_blank', rel: 'noopener noreferrer' }, 'Open trading bot')));
    sheet.appendChild(h('div', { class: 'desc' }, 'In the bot, paste the contract address above to trade this token.'));
    sheet.appendChild(h('div', { class: 'warnbox' }, '⚠️ Note: All critical security audit findings have been fixed. Trade with small amounts.'));
  }
  sheet.appendChild(socialForm(t));
  sheet.appendChild(boostBox(t));
  const xb = xpBox(t); if (xb) sheet.appendChild(xb);
  sheet.appendChild(sentimentBox(t.id));
  sheet.appendChild(commentsBox(t.id));
  m.textContent = ''; m.appendChild(sheet);
}

// ── Trade panel: pick buy or sell and an amount, then open GemBot straight on that trade ──
// XePoly: bet UP or DOWN on this token against another player. The bet itself is placed in the Telegram bot.
function xpBox(t) {
  if (!t || !/^(xrs|[a-z0-9]{1,16}-[a-z0-9]{8,12})$/i.test(String(t.id)) || !state.bot || !/^https:\/\//.test(state.bot)) return null;
  if (!(Number(t.liq) >= 10000) || !(Number(t.price_xrs) > 0)) return null; // thin tokens are not offered (their price is too easy to push)
  const base = String(state.bot).replace(/\/+$/, '');
  const mk = (d, label, cls) => h('a', { class: 'btn tgo xp' + cls, target: '_blank', rel: 'noopener noreferrer', href: base + '?start=xp_' + t.id + '_' + d }, label);
  return h('div', { class: 'tpanel xpbox' },
    h('div', { class: 'xptitle' }, '🎯 XePoly: bet on ' + (t.sym || 'this token')),
    h('div', { class: 'xpsub' }, 'Will the price be higher or lower? Another player takes the other side and the winner takes the pot.'),
    h('div', { class: 'ttabs' }, mk('u', 'Bet UP 📈', ' xpup'), mk('d', 'Bet DOWN 📉', ' xpdown')),
    h('a', { class: 'btn tgo xp xpmk', target: '_blank', rel: 'noopener noreferrer', href: base + '?start=xm_' + t.id }, '🎯 Target price markets · live odds'),
    h('div', { class: 'note' }, 'Opens GemBot. Bet UP or DOWN against another player, or bet YES or NO on a target price with live pool odds. You pick the window (1h, 4h or 24h) and the stake in XRS or $GEMS, and confirm there. Prices come from GEMDEX. A small fee comes off the winnings. Bet only what you can afford to lose. Not financial advice.'));
}
function tradeBox(t) {
  if (!t || !/^[a-z0-9]{1,16}-[a-z0-9]{8,12}$/i.test(String(t.id)) || !state.bot || !/^https:\/\//.test(state.bot)) return null;
  let side = 'buy', amt = '100', pct = 50;
  const BUY = ['10', '100', '500', '1000'], SELL = [25, 50, 75, 100];
  const wrap = h('div', { class: 'tpanel' });
  const bBuy = h('button', { type: 'button', class: 'on' }, 'Buy'), bSell = h('button', { type: 'button' }, 'Sell');
  const chipsEl = h('div', { class: 'tchips' });
  const inp = h('input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', class: 'tin', placeholder: 'Custom amount in XRS', maxlength: '12' });
  const est = h('div', { class: 'test' });
  const go = h('a', { class: 'btn tgo', target: '_blank', rel: 'noopener noreferrer', href: '#' });
  const okAmt = () => /^\d{1,7}(\.\d{1,4})?$/.test(amt) && Number(amt) >= 0.1 && Number(amt) <= 1000000;
  function render() {
    bBuy.className = side === 'buy' ? 'on' : ''; bSell.className = side === 'sell' ? 'on' : '';
    chipsEl.textContent = '';
    const list = side === 'buy' ? BUY : SELL;
    list.forEach((v) => {
      const on = side === 'buy' ? amt === v : pct === v;
      const c = h('button', { type: 'button', class: on ? 'on' : '' }, side === 'buy' ? v + ' XRS' : v + '%');
      c.addEventListener('click', () => { if (side === 'buy') { amt = v; inp.value = ''; } else pct = v; render(); });
      chipsEl.appendChild(c);
    });
    inp.style.display = side === 'buy' ? '' : 'none';
    const base = String(state.bot).replace(/\/+$/, ''), id = String(t.id).toLowerCase();
    if (side === 'buy') {
      const ok = okAmt();
      const n = Number(amt), px = Number(t.price_xrs);
      est.textContent = ok && px > 0 ? 'You get about ' + Math.round(n * 0.97 / px).toLocaleString('en-US') + ' ' + t.sym + ' (estimate at the current price)' : (ok ? '' : 'Enter an amount from 0.1 to 1,000,000 XRS');
      go.textContent = ok ? 'Buy ' + amt + ' XRS in GemBot' : 'Enter an amount';
      go.setAttribute('href', ok ? base + '?start=b_' + id + '_' + amt : '#');
      go.className = 'btn tgo' + (ok ? '' : ' off');
    } else {
      est.textContent = 'Sells the share of your ' + t.sym + ' you pick';
      go.textContent = 'Sell ' + pct + '% in GemBot';
      go.setAttribute('href', base + '?start=s_' + id + '_' + pct);
      go.className = 'btn tgo';
    }
  }
  bBuy.addEventListener('click', () => { side = 'buy'; render(); });
  bSell.addEventListener('click', () => { side = 'sell'; render(); });
  inp.addEventListener('input', () => { amt = inp.value.trim().replace(',', '.'); render(); });
  go.addEventListener('click', (e) => { if (go.className.indexOf('off') >= 0) e.preventDefault(); });
  wrap.appendChild(h('div', { class: 'ttabs' }, bBuy, bSell));
  wrap.appendChild(chipsEl); wrap.appendChild(inp); wrap.appendChild(est); wrap.appendChild(go);
  wrap.appendChild(h('div', { class: 'note' }, 'This opens GemBot on this trade. You confirm there, and the exact quote is shown before you do.'));
  render();
  return wrap;
}

// ── Activity panel: 5M / 1H / 6H / 24H txns, volume, buyers and sellers ─────
function activityBox(t) {
  const act = t.act; if (!act || !act.wins) return null;
  const keys = [['5m', '5M', 300e3], ['1h', '1H', 3600e3], ['6h', '6H', 6 * 3600e3], ['24h', '24H', 86400e3]];
  let cur = '24h';
  const wrap = h('div', { class: 'actp' }), tabs = h('div', { class: 'atabs' }), body = h('div', { class: 'abody' }), note = h('div', { class: 'note' });
  const cnt = (n) => Number(n || 0).toLocaleString('en-US');
  const usd = (n) => fmtUsd(Number(n || 0));
  function bar(x, y) {
    const tot = x + y, gx = tot > 0 ? x / tot : 0.5;
    const g = h('i', { class: 'g' }), r = h('i', { class: 'r' });
    g.style.flexGrow = String(Math.max(gx, 0.03)); r.style.flexGrow = String(Math.max(1 - gx, 0.03));
    return h('div', { class: 'abar' }, g, r);
  }
  function pair(l1, v1, l2, v2, x, y) {
    return h('div', { class: 'apair' }, h('div', { class: 'aph' }, h('span', null, l1), h('span', null, l2)), h('div', { class: 'apv' }, h('b', null, v1), h('b', null, v2)), bar(x, y));
  }
  function one(l, v) { return h('div', { class: 'aone' }, h('span', null, l), h('b', null, v)); }
  function draw() {
    const w = act.wins[cur] || {};
    tabs.textContent = '';
    keys.forEach((k) => {
      const wv = act.wins[k[0]] || {};
      const c = h('button', { class: 'atab' + (k[0] === cur ? ' on' : ''), type: 'button' }, h('span', null, k[1]), pctSpan(wv.chg));
      c.addEventListener('click', () => { cur = k[0]; draw(); });
      tabs.appendChild(c);
    });
    body.textContent = '';
    body.appendChild(h('div', { class: 'acl' }, one('TXNS', cnt(w.tx)), one('VOLUME', usd(w.vol)), one('TRADERS', cnt(w.traders))));
    body.appendChild(h('div', { class: 'acr' },
      pair('BUYS', cnt(w.buys), 'SELLS', cnt(w.sells), w.buys || 0, w.sells || 0),
      pair('BUY VOL', usd(w.bvol), 'SELL VOL', usd(w.svol), w.bvol || 0, w.svol || 0),
      pair('BUYERS', cnt(w.buyers), 'SELLERS', cnt(w.sellers), w.buyers || 0, w.sellers || 0)));
    const ms = keys.find((k) => k[0] === cur)[2];
    note.textContent = act.from && act.from > Date.now() - ms ? 'Counted from trades recorded since ' + new Date(act.from).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + '. Earlier trades are not included.' : '';
    note.hidden = !note.textContent;
  }
  draw();
  wrap.append(tabs, body, note);
  return wrap;
}

// ── Token info card (dexdata style rows) ───────────────────────────────────
function fmtCompact(n) {
  if (!Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(2) + 'K';
  return n.toFixed(a >= 100 ? 0 : 2);
}
function shortAddr(a) { a = String(a || ''); return a.length > 14 ? a.slice(0, 5) + '…' + a.slice(-5) : a; }
function copyChip(text) {
  const b = h('button', { class: 'mini', type: 'button' }, 'Copy');
  b.addEventListener('click', () => { try { navigator.clipboard.writeText(text); b.textContent = 'Copied'; } catch (e) { b.textContent = 'Select manually'; } });
  return h('span', { class: 'addr' }, h('code', null, shortAddr(text)), b);
}
function irow(label, value) { return h('div', { class: 'irow' }, h('span', { class: 'il' }, label), h('span', { class: 'iv' }, value)); }

function holdersBox(t, sym, withHolders, hname) {
  hname = hname || 'Holders';
  const wrap = h('div', { class: 'holders' });
  const tabs = h('div', { class: 'tabs' });
  const body = h('div', { class: 'hbody' }, h('div', { class: 'note' }, 'Loading…'));
  const tabBtn = {};
  let cur = 'trades', timer = null, holdersLabel = 'Holders', tshown = 10, openKey = null;
  const ago = (ms) => { const m = Math.max(0, Math.floor((Date.now() - ms) / 60000)); return m < 1 ? 'just now' : m < 60 ? m + 'm ago' : m < 1440 ? Math.floor(m / 60) + 'h ago' : Math.floor(m / 1440) + 'd ago'; };
  const short = (a) => a.slice(0, 4) + '…' + a.slice(-4);
  const copyAddr = (a, span) => span.addEventListener('click', () => { try { navigator.clipboard.writeText(a); const o = span.textContent; span.textContent = 'Copied'; setTimeout(() => { span.textContent = o; }, 1200); } catch (e) {} });
  const mark = () => Object.keys(tabBtn).forEach((k) => { tabBtn[k].className = 'rb' + (k === cur ? ' on' : ''); });
  async function loadTrades() {
    try {
      const r = await fetch('/api/trades/' + encodeURIComponent(t.id)); if (!r.ok) throw new Error();
      const d = await r.json();
      if (cur !== 'trades') return;
      body.textContent = '';
      if (!d.trades.length) { body.appendChild(h('div', { class: 'note' }, 'No trades recorded yet. New trades appear here within a minute.')); return; }
      const EXPLORER_TX = 'https://explorer.xerisweb.com/tx/';
      const when = (ms) => { const d = new Date(ms); const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }); const day = d.toDateString() === new Date().toDateString() ? '' : (d.getMonth() + 1) + '/' + d.getDate(); return h('span', { class: 'tm', title: ago(ms) }, h('b', null, hm), day ? h('i', null, day) : null); };
      const tbl = h('div', { class: 'ttable' });
      tbl.appendChild(h('div', { class: 'tth' }, h('span', null, 'Time'), h('span', null, 'Type'), h('span', null, 'USD'), h('span', null, 'Amount'), h('span', { class: 'tx' }, 'Tx'), h('span', null, 'Maker')));
      const scroller = h('div', { class: 'tscroll' }, tbl);
      let panel = null;
      const closePanel = () => { if (panel) { panel.remove(); panel = null; } tbl.querySelectorAll('.ttr.sel').forEach((r) => r.classList.remove('sel')); };
      const openPanel = async (row, x, key) => {
        closePanel(); openKey = key; row.classList.add('sel');
        panel = h('div', { class: 'wpanel' }, h('div', { class: 'note' }, 'Loading wallet…'));
        panel.style.width = Math.max(240, scroller.clientWidth - 2) + 'px';
        row.after(panel);
        const mine = panel;
        try {
          const r = await fetch('/api/wallet/' + encodeURIComponent(t.id) + '/' + encodeURIComponent(x.w)); if (!r.ok) throw new Error();
          const j = await r.json(); if (panel !== mine) return;
          const cp = h('button', { type: 'button', class: 'rb' }, 'Copy wallet'); cp.addEventListener('click', () => { try { navigator.clipboard.writeText(x.w); cp.textContent = 'Copied'; setTimeout(() => { cp.textContent = 'Copy wallet'; }, 1200); } catch (e) {} });
          const pcls = j.pnl >= 0 ? 'up' : 'down';
          const tile = (lab, val, sub, cls) => h('div', { class: 'wt' }, h('span', null, lab), h('b', { class: cls || '' }, val), sub ? h('i', null, sub) : null);
          mine.textContent = '';
          mine.appendChild(h('div', { class: 'wh' }, h('code', null, short(x.w)), cp));
          mine.appendChild(h('div', { class: 'wg' },
            tile('Bought', fmtUsd(j.bought.usd), fmtCompact(j.bought.tok) + ' ' + sym + ' · ' + j.bought.n + ' txn' + (j.bought.n === 1 ? '' : 's')),
            tile('Sold', fmtUsd(j.sold.usd), fmtCompact(j.sold.tok) + ' ' + sym + ' · ' + j.sold.n + ' txn' + (j.sold.n === 1 ? '' : 's')),
            tile('PnL', (j.pnl >= 0 ? '+' : '-') + fmtUsd(Math.abs(j.pnl)), 'sold + holding − bought', pcls),
            tile('Holding now', j.balance == null ? 'Unknown' : fmtCompact(j.balance) + ' ' + sym, j.balance_usd == null ? '' : '≈ ' + fmtUsd(j.balance_usd))));
          mine.appendChild(h('div', { class: 'note' }, 'Based on the trades the screener has recorded' + (j.since ? ' since ' + new Date(j.since).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '') + '. Holding is read live from the chain.'));
        } catch (e) { if (panel === mine) { mine.textContent = ''; mine.appendChild(h('div', { class: 'note' }, 'Wallet details are not available right now.')); } }
      };
      d.trades.forEach((x) => {
        const w = h('span', { class: 'ha', title: 'Tap the row for this wallet' }, short(x.w));
        const side = h('span', { class: 'side ' + (x.side === 'buy' ? 'buy' : 'sell') }, x.side === 'buy' ? 'BUY' : 'SELL');
        let link;
        if (/^[1-9A-HJ-NP-Za-km-z]{40,110}$/.test(x.s || '')) {
          link = h('a', { class: 'txl', href: EXPLORER_TX + x.s + '?network=mainnet', target: '_blank', rel: 'noopener noreferrer', title: 'View this transaction on the Xeris explorer', 'aria-label': 'View transaction on explorer' }, '↗');
        } else link = h('span', { class: 'txl off', title: 'Transaction link not available' }, '–');
        const key = x.s || (x.w + ':' + x.t);
        const row = h('div', { class: 'ttr tap', title: 'Tap to see this wallet' }, when(x.t), side, h('b', null, fmtUsd(x.usd)), h('span', null, fmtCompact(x.tok)), link, w);
        row.addEventListener('click', (ev) => { if (ev.target.closest && ev.target.closest('a')) return; if (row.classList.contains('sel')) { closePanel(); openKey = null; } else openPanel(row, x, key); });
        tbl.appendChild(row);
        if (openKey === key) openPanel(row, x, key);
      });
      body.appendChild(scroller);
      body.appendChild(h('div', { class: 'note' }, 'Trades are read from the chain as blocks arrive. Sizes and values are estimates at the price when the trade happened.'));
    } catch (e) { if (cur === 'trades') { body.textContent = ''; body.appendChild(h('div', { class: 'note' }, 'Trades are not available right now.')); } }
  }
  async function loadHolders(kind) {
    try {
      const r = await fetch('/api/holders/' + encodeURIComponent(t.id) + (kind === 'wrapped' ? '?kind=wrapped' : '')); if (!r.ok) throw new Error();
      const d = await r.json();
      const tb = kind === 'wrapped' ? tabBtn.wrapped : tabBtn.holders; if (tb) tb.textContent = (kind === 'wrapped' ? 'wXRS holders' : hname) + ' (' + Number(d.count).toLocaleString() + ')';
      if (cur !== (kind === 'wrapped' ? 'wrapped' : 'holders')) return;
      body.textContent = '';
      if (!d.holders.length) { body.appendChild(h('div', { class: 'note' }, 'No holders yet.')); return; }
      if (d.cluster) {
        const c = d.cluster, box2 = h('div', { class: 'dcl' });
        const pf = (p) => (p < 0.1 && p > 0 ? p.toFixed(3) : p.toFixed(2)) + '%';
        box2.appendChild(h('div', { class: 'dct' }, 'DEV & LINKED WALLETS'));
        box2.appendChild(h('div', { class: 'dcb' }, h('b', null, pf(c.pct)), h('span', null, ' of supply across ' + c.wallets + ' wallet' + (c.wallets === 1 ? '' : 's'))));
        const dv = h('span', { class: 'ha', title: 'Tap to copy the wallet address' }, short(c.dev)); copyAddr(c.dev, dv);
        box2.appendChild(h('div', { class: 'dcr' }, dv, h('span', { class: 'tag' }, 'Dev'), h('span', { class: 'hp' }, pf(c.dev_pct))));
        c.linked.forEach((x) => {
          const wa = h('span', { class: 'ha', title: 'Tap to copy the wallet address' }, short(x.a)); copyAddr(x.a, wa);
          box2.appendChild(h('div', { class: 'dcr' }, wa, h('span', { class: 'tag lnk' }, x.dir === 'in' ? 'Sent to dev' : x.dir === 'both' ? 'Linked' : 'From dev'), h('span', { class: 'hp' }, pf(x.pct))));
        });
        box2.appendChild(h('div', { class: 'note' }, c.linked_seen ? 'Linked means the wallet sent or received tokens or XRS directly with the dev wallet in transactions the screener has read. Wallets funded in other ways cannot be seen.' : 'No wallets linked to the dev have been seen yet. The screener only sees transfers made while it has been reading the chain.'));
        body.appendChild(box2);
      }
      d.holders.forEach((x, i) => {
        const a = h('span', { class: 'ha', title: 'Tap to copy the wallet address' }, short(x.a)); copyAddr(x.a, a);
        const tags = [];
        if (x.dev) tags.push(h('span', { class: 'tag' }, 'Dev'));
        if (x.linked) tags.push(h('span', { class: 'tag lnk' }, 'Linked'));
        if (x.pool) tags.push(h('span', { class: 'tag pl' }, 'Pool'));
        if (x.tag) tags.push(h('span', { class: 'tag ' + (x.tag === 'Took profit' ? 'tp' : 'cl') }, x.tag));
        const pct = x.pct == null ? '' : x.pct.toFixed(x.pct < 0.1 ? 3 : 2) + '%';
        const l2 = 'Holds ' + (pct || '—') + (x.avg_mc != null ? ' · Avg. entry ' + fmtUsd(x.avg_mc) + ' MC' : ' · ' + fmtCompact(x.bal) + ' ' + sym);
        let pnl = null;
        if (x.mult != null && isFinite(x.mult)) {
          const upx = x.mult >= 1;
          pnl = h('span', { class: upx ? 'up' : 'down' }, (upx ? '▲ ' : '▼ ') + (x.mult >= 2 ? x.mult.toFixed(x.mult >= 10 ? 0 : 1) + '×' : Math.abs((x.mult - 1) * 100).toFixed(1) + '%'));
        }
        body.appendChild(h('div', { class: 'hrow hr2' }, h('span', { class: 'hn' }, String(i + 1)),
          h('div', { class: 'hmid' }, h('div', { class: 'hl1' }, a, tags), h('div', { class: 'hl2' }, l2)),
          h('div', { class: 'hrt' }, h('b', null, x.usd == null ? fmtCompact(x.bal) : fmtUsd(x.usd)), pnl)));
      });
      if (d.holders.some((x) => x.mult != null)) body.appendChild(h('div', { class: 'note' }, 'Up or down uses the trades the screener has recorded' + (d.since ? ' since ' + new Date(d.since).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '') + ': what a wallet sold plus what it still holds, against what it bought. Wallets with no recorded buys show no figure. Values are estimates.'));
      if (t.id === 'xrs' && kind === 'wrapped') body.appendChild(h('div', { class: 'note' }, 'Holders of wrapped XRS (wXRS), straight from the Xeris node.'));
      if (d.native) body.appendChild(h('div', { class: 'note' }, 'The node has no list of native holders, so this ranks the ' + d.seen + ' wallets the screener has seen (of ' + Number(d.count).toLocaleString() + ' accounts). Company wallets are left out, as in the circulating supply. Shares are of the circulating supply.'));
      if (!d.native && d.count > d.holders.length) body.appendChild(h('div', { class: 'note' }, 'Showing the top ' + d.holders.length + ' holders. Balances come from the Xeris node and may include the bonding curve and pool wallets.'));
    } catch (e) { if (cur === 'holders') { body.textContent = ''; body.appendChild(h('div', { class: 'note' }, 'Holders are not available right now.')); } }
  }
  const show = (k) => { cur = k; mark(); body.textContent = ''; body.appendChild(h('div', { class: 'note' }, 'Loading…')); if (k === 'trades') loadTrades(); else loadHolders(k); };
  const mk = (k, label) => { const b = h('button', { type: 'button', class: 'rb' }, label); b.addEventListener('click', () => show(k)); tabBtn[k] = b; tabs.appendChild(b); };
  mk('trades', 'Trades');
  if (withHolders) mk('holders', hname);
  if (withHolders && t.id === 'xrs') mk('wrapped', 'wXRS holders');
  wrap.appendChild(tabs); wrap.appendChild(body);
  show('trades');
  if (withHolders) {
    const lab = (k, name, q) => fetch('/api/holders/' + encodeURIComponent(t.id) + q).then((r) => (r.ok ? r.json() : null)).then((d) => { if (d && tabBtn[k]) tabBtn[k].textContent = name + ' (' + Number(d.count).toLocaleString() + ')'; }).catch(() => {});
    lab('holders', hname, '');
    if (t.id === 'xrs') lab('wrapped', 'wXRS holders', '?kind=wrapped');
  }
  timer = setInterval(() => { if (!wrap.isConnected || openId !== t.id) { clearInterval(timer); return; } if (cur === 'trades') loadTrades(); }, 15000);
  return wrap;
}

function infoCard(t) {
  const i = t.info;
  if (!i) return null;
  const card = h('div', { class: 'info' });
  card.appendChild(h('div', { class: 'ititle' }, 'TOKEN INFO'));
  if (i.created_ms) {
    const d = new Date(i.created_ms).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    card.appendChild(irow('Token created', d + (t.age_h != null ? ' · ' + fmtAge(t.age_h) + ' ago' : '')));
  }
  if (i.token_id) card.appendChild(irow(t.sym + ' token', copyChip(i.token_id)));
  card.appendChild(irow('Contract', copyChip(t.id)));
  if (i.creator) card.appendChild(irow('Dev', copyChip(i.creator)));
  const dlCell = h('span', null, 'Checking…');
  fetch('/api/holders/' + encodeURIComponent(t.id)).then((r) => (r.ok ? r.json() : null)).then((d) => { const c = d && d.cluster; dlCell.textContent = c ? c.pct.toFixed(2) + '% across ' + c.wallets + ' wallet' + (c.wallets === 1 ? '' : 's') + (c.linked_seen ? '' : ' (no linked wallets seen yet)') : 'Unavailable'; }).catch(() => { dlCell.textContent = 'Unavailable'; });
  card.appendChild(irow('Dev holds now', i.dev_hold ? i.dev_hold.pct.toFixed(2) + '% · ' + fmtCompact(i.dev_hold.amount) + ' ' + t.sym : 'Unavailable'));
  card.appendChild(irow('Dev + linked wallets', dlCell));
  if (i.other_launches && i.other_launches.length) {
    const box = h('span', { class: 'chips' });
    i.other_launches.forEach((o) => {
      const b = h('button', { class: 'chip', type: 'button' }, o.sym + ' · ' + (STATUS[o.status] || o.status));
      b.addEventListener('click', () => openDetail(o.id));
      box.appendChild(b);
    });
    card.appendChild(irow("Dev's other launches", box));
  } else card.appendChild(irow("Dev's other launches", 'None seen'));
  card.appendChild(irow('Creator reward', i.reward_pct + '% · ' + fmtCompact(i.reward_earned) + ' XRS earned'));
  card.appendChild(irow('Launchpad', i.launchpad));
  card.appendChild(irow('Exchange', i.exchange));
  if (i.pair) {
    card.appendChild(irow('Top pair', i.pair.name));
    card.appendChild(irow('Pool', copyChip(i.pair.pool)));
  }
  card.appendChild(irow('Supply', fmtCompact(i.supply)));
  if (i.supply > 0) {
    const pc = (x) => (x / i.supply * 100).toFixed(1) + '%';
    card.appendChild(irow('Split', 'Sale ' + pc(i.sale) + ' · DEX liquidity ' + pc(i.dex) + ' · Other ' + pc(i.other)));
  }
  return card;
}

async function openXrs() {
  openId = 'xrs'; setHash('xrs');
  const m = $('#modal');
  m.hidden = false; m.textContent = '';
  m.appendChild(h('div', { class: 'sheet' }, h('div', { class: 'empty' }, 'Loading…')));
  let t;
  try { const r = await fetch('/api/xrs'); if (!r.ok) throw new Error(); t = await r.json(); }
  catch (e) { if (openId === 'xrs') { m.textContent = ''; m.appendChild(h('div', { class: 'sheet' }, closeBtn(), h('div', { class: 'empty' }, 'XRS data is not ready yet. Try again in a minute.'))); } return; }
  if (openId !== 'xrs') return;
  const sheet = h('div', { class: 'sheet' });
  sheet.appendChild(closeBtn());
  sheet.appendChild(bannerEl(t.banner));
  sheet.appendChild(h('div', { class: 'who' }, avatar({ sym: 'XRS', img: '/xrs.png' }), h('div', { class: 'nm' }, h('div', { class: 'symline' }, h('h2', null, 'XRS'), socLinks(t.links)), h('div', { class: 'sub' }, 'Xeris · native coin'))));
  sheet.appendChild(h('div', { class: 'big' }, '$' + (t.price_usd >= 1 ? t.price_usd.toFixed(2) : t.price_usd.toPrecision(4))));
  sheet.appendChild(h('div', { class: pctClass(t.chg24h != null ? t.chg24h : t.chg6h) }, (t.chg24h != null ? '24h ' + fmtPct(t.chg24h) : t.chg6h != null ? '6h ' + fmtPct(t.chg6h) : 'Price change appears as history builds')));
  sheet.appendChild(chartBox('/api/xrs', t.candles, t.mc_candles || [], t.tf || '5m', t.since, !!(t.mc_candles && t.mc_candles.length), false, true));
  if (state.bot && /^https:\/\//.test(state.bot)) {
    const base = String(state.bot).replace(/\/+$/, '');
    sheet.appendChild(h('div', { class: 'tpanel' },
      h('div', { class: 'ttabs' }, h('a', { class: 'btn tgo', target: '_blank', rel: 'noopener noreferrer', href: base + '?start=xb' }, 'Buy XRS with xUSDC'), h('a', { class: 'btn tgo', target: '_blank', rel: 'noopener noreferrer', href: base + '?start=xs' }, 'Sell XRS for xUSDC')),
      h('div', { class: 'note' }, 'Opens GemBot on the XRS/xUSDC pool. You pick the amount and confirm there, and the quote is shown first.')));
  }
  const ago = (ms) => (ms ? fmtAge(Math.max(0, Date.now() - ms) / 3600e3) + ' ago' : '—');
  const boxes = [];
  if (t.mcap) boxes.push(box('MARKET CAP', fmtUsd(t.mcap)));
  if (t.fdv && t.supply && t.supply.circ) boxes.push(box('FULLY DILUTED', fmtUsd(t.fdv)));
  if (t.supply) boxes.push(box('TOTAL SUPPLY', fmtCompact(t.supply.total) + ' XRS'));
  if (t.supply && t.supply.circ) boxes.push(box('CIRCULATING', fmtCompact(t.supply.circ) + ' XRS'));
  if (t.liq != null) boxes.push(box('POOL LIQUIDITY', fmtUsd(t.liq)));
  boxes.push(box(t.vol_src === 'node' ? 'VOLUME 24H' : 'VOLUME 24H (EST.)', fmtUsd(t.vol24)));
  boxes.push(box('1H / 6H', [pctSpan(t.chg1h), ' / ', pctSpan(t.chg6h)]));
  boxes.push(box('PAIR', 'XRS / xUSDC'));
  if (t.ath) {
    boxes.push(box('ATH PRICE', '$' + (t.ath.price >= 1 ? t.ath.price.toFixed(2) : t.ath.price.toPrecision(4))));
    boxes.push(box('DOWN FROM ATH', [pctSpan(t.ath.down_pct)]));
    boxes.push(box('ATH REACHED', ago(t.ath.t)));
  }
  const nb = [];
  if (t.net) {
    const n = t.net;
    if (n.staked > 0) nb.push(box('TOTAL STAKED', fmtCompact(n.staked) + ' XRS' + (t.supply && (t.supply.circ || t.supply.total) ? ' (' + (n.staked / (t.supply.circ || t.supply.total) * 100).toFixed(1) + '% of circulating)' : '')));
    if (n.staked > 0) nb.push(box('STAKED VALUE', fmtUsd(n.staked * t.price_usd)));
    if (t.mining) { nb.push(box('TOTAL MINED', fmtCompact(t.mining.mined) + ' XRS')); nb.push(box('MINING LEFT', fmtCompact(Math.max(0, t.mining.cap - t.mining.mined)) + ' XRS')); if (t.mining.reward) nb.push(box('BLOCK REWARD', t.mining.reward + ' XRS')); if (t.mining.wrapped) nb.push(box('WRAPPED (wXRS)', fmtCompact(t.mining.wrapped) + ' XRS')); }
    if (n.validators) nb.push(box('VALIDATORS', String(n.validators)));
    if (n.height) nb.push(box('BLOCK HEIGHT', n.height.toLocaleString()));
    if (n.accounts) nb.push(box('ACCOUNTS', n.accounts.toLocaleString()));
    if (n.txs) nb.push(box('TRANSACTIONS', n.txs.toLocaleString()));
  }
  sheet.appendChild(h('div', { class: 'grid2' }, boxes));
  sheet.appendChild(holdersBox({ id: 'xrs' }, 'XRS', true, 'Holders'));
  if (nb.length) { sheet.appendChild(h('div', { class: 'note' }, 'Network')); sheet.appendChild(h('div', { class: 'grid2' }, nb)); }
  const bits = ['Price is the XRS/xUSDC pool on the Xeris DEX.'];
  if (t.vol_src !== 'node') bits.push('Volume is estimated from pool movement.');
  if (t.supply && t.supply.src === 'node') bits.push('Supply, mining and pool volume come from the Xeris node. Market cap uses the circulating supply.');
  else if (t.supply) bits.push('Supply figures are set by hand (700M total), because the node could not be read. Market cap uses the circulating supply.');
  else bits.push('Supply and market cap are not shown because the node does not report the XRS supply.');
  if (t.since) bits.push('ATH is the highest price this screener has recorded (since ' + new Date(t.since).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ').');
  sheet.appendChild(h('div', { class: 'desc' }, bits.join(' ')));
  const xpx = xpBox({ id: 'xrs', sym: 'XRS', liq: t.liq, price_xrs: 1 }); if (xpx) sheet.appendChild(xpx);
  sheet.appendChild(sentimentBox('xrs'));
  sheet.appendChild(commentsBox('xrs'));
  m.textContent = ''; m.appendChild(sheet);
}
function closeBtn() { return h('button', { class: 'x', type: 'button', 'aria-label': 'Close', on: { click: closeDetail } }, '×'); }
function closeDetail() { openId = null; setHash(''); const m = $('#modal'); m.hidden = true; m.textContent = ''; }

// ── Data ────────────────────────────────────────────────────────────────────
async function refresh() {
  try {
    const r = await fetch('/api/tokens');
    if (!r.ok) throw new Error();
    const j = await r.json();
    state = { tokens: j.tokens || [], bot: j.bot || '', boost: j.boost || { packs: [], contact: '' }, profiles: j.profiles || 0, vol24: j.vol24 || 0, vol24_tokens: j.vol24_tokens || 0, txns24: j.txns24 || 0, txns24_xrs: j.txns24_xrs || 0, txns24_tokens: j.txns24_tokens || 0, vol24_xrs: j.vol24_xrs, xrsUsd: j.xrsUsd || 0, updated: j.updated || 0, ready: !!j.ready };
    if (j.site) { $('#site').textContent = j.site; document.title = j.site; }
    render();
  } catch (e) { /* keep showing the last data */ }
}

document.addEventListener('DOMContentLoaded', () => {
  $('#q').addEventListener('input', (e) => { query = e.target.value; render(); });
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeDetail(); });
  $('#xrs').addEventListener('click', () => openXrs());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDetail(); });
  render();
  refresh();
  setInterval(refresh, 30000);
  setInterval(() => { if (chain === 'sol' && !openId) solLoad(); }, 60000);
  const fromHash = () => { const ms = /^#sol:([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(location.hash); if (ms) { if (chain !== 'sol') setChain('sol'); if (openId !== 'sol:' + ms[1]) openSol(ms[1]); return; } if (location.hash === '#xrs') { if (openId !== 'xrs') openXrs(); return; } const m = /^#(?:lp_)?([a-z0-9][a-z0-9_-]{2,80})$/i.exec(location.hash); if (m && m[1].toLowerCase() !== openId) openDetail(m[1].toLowerCase()); };
  fromHash();
  window.addEventListener('hashchange', fromHash);
});

// ── Solana: chain switch, lists and look-up by address ──────────────────────
function setChain(c) {
  chain = c; query = ''; $('#q').value = '';
  try { localStorage.setItem('gem_chain', c); } catch (e) { /* ignore */ }
  render();
}
function renderChains() {
  const box = $('#chains'); box.textContent = '';
  [['xeris', 'Xeris', '/xeris-x.png'], ['sol', 'Solana', null]].forEach(([k, label, img]) => {
    const b = h('button', { type: 'button', class: 'chn' + (chain === k ? ' on' : '') }, k === 'xeris' ? h('img', { src: img, alt: '', width: "20", height: "20" }) : h('i', { class: 'sold' }), label);
    b.addEventListener('click', () => { if (chain !== k) setChain(k); });
    box.appendChild(b);
  });
}
async function solLoad(force) {
  const kind = solTab;
  if (solBusy) return;
  if (solData[kind] && !force && Date.now() - solData[kind].t < 55000) return;
  solBusy = true; solErr = '';
  try {
    const r = await fetch('/api/sol-list?kind=' + kind);
    if (!r.ok) throw new Error();
    solData[kind] = await r.json();
  } catch (e) { solErr = 'Solana data is not available right now. Try again in a minute.'; }
  solBusy = false;
  if (chain === 'sol' && !openId) solRender();
}
function solRender() {
  const tabs = $('#tabs'); tabs.textContent = '';
  [['trending', 'Trending'], ['pump', 'Pump.fun'], ['new', 'New pairs']].forEach(([k, label]) => {
    tabs.appendChild(h('button', { class: 'tab' + (k === solTab && !query ? ' on' : ''), type: 'button', on: { click: () => { solTab = k; query = ''; $('#q').value = ''; solRender(); solLoad(); } } }, label));
  });
  $('#q').placeholder = 'Search symbol or paste a Solana token address';
  const q = query.trim();
  $('#hint').textContent = q ? 'Search results' : solTab === 'new' ? 'Newest Solana pairs. These are brand new and risky.' : solTab === 'pump' ? 'Tokens launched on Pump.fun, by 24h volume. Very risky.' : 'Trending Solana pairs, last 6 hours.';
  $('#profs').hidden = true;
  const list = $('#list'); list.textContent = '';
  if (SOL_RE.test(q)) {
    const go = h('button', { class: 'btn', type: 'button' }, 'Look up this Solana token');
    go.addEventListener('click', () => openSol(q));
    list.appendChild(h('div', { class: 'solgo' }, h('code', null, q.slice(0, 6) + '…' + q.slice(-6)), go));
  }
  const d = solData[solTab];
  if (!d) { list.appendChild(h('div', { class: 'empty' }, solErr || 'Loading Solana tokens…')); solLoad(); }
  else {
    let items = d.tokens;
    if (q && !SOL_RE.test(q)) { const ql = q.toLowerCase(); items = items.filter((t) => (t.sym + ' ' + t.name).toLowerCase().indexOf(ql) >= 0); }
    if (!items.length && !SOL_RE.test(q)) list.appendChild(h('div', { class: 'empty' }, q ? 'No match in this list. Paste the token address to look it up.' : 'Nothing here yet.'));
    items.forEach((t) => list.appendChild(solRow(t)));
    if (solErr) list.appendChild(h('div', { class: 'note' }, solErr));
  }
  $('#xrs').textContent = '';
  if (state.xrsUsd > 0) $('#xrs').append('XRS ', h('b', null, '$' + state.xrsUsd.toFixed(4)));
  $('#mstat').hidden = true;
  $('#upd').textContent = d ? 'Updated ' + new Date(d.t).toLocaleTimeString() + ' · data: GeckoTerminal' + (d.src === 'new-pairs-filter' ? ' · Pump.fun list is filtered from new pairs' : '') : '';
}
function ddBadge(d) {
  if (!d || !d.paid) return null;
  const when = d.at ? ' since ' + new Date(d.at).toISOString().slice(0, 10) : '';
  const a = { class: 'tag dd', title: 'DexData Paid' + when, 'aria-label': 'DexData Paid' + when };
  if (d.url && /^https:\/\/([a-z0-9-]+\.)*dexdata\.org\//i.test(d.url)) { a.href = d.url; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; return h('a', a, 'DD Paid'); }
  return h('span', a, 'DD Paid');
}
function solRow(t) {
  const el = h('div', { class: 'row', role: 'button', tabindex: '0' });
  el.appendChild(h('div', { class: 'head' },
    h('div', { class: 'who' }, avatar({ sym: t.sym, img: t.img }), h('div', { class: 'nm' }, h('div', { class: 'sym' }, t.sym, h('span', { class: 'tag' }, 'SOL'), t.pump ? h('span', { class: 'tag pf' }, 'PUMP') : null), h('div', { class: 'sub' }, t.name))),
    h('div', { class: 'hr' }, h('div', { class: 'age' }, t.created ? fmtAge(Math.max(0, Date.now() - t.created) / 3600e3) : ''))));
  el.appendChild(h('div', { class: 'stats' },
    cell(fmtPrice(t.price_usd), 'PRICE'), cell(fmtUsd(t.mcap), 'MCAP'), cell(fmtUsd(t.vol24), 'VOL 24H'),
    cell(fmtPct(t.chg6h), t.chg6h == null ? 'CHG' : '6H', pctClass(t.chg6h))));
  const open = () => openSol(t.addr);
  el.addEventListener('click', open);
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
  return el;
}
function solBox(t) {
  const addr = t.addr, sym = t.sym || '';
  const wrap = h('div', { class: 'holders' });
  const tabs = h('div', { class: 'tabs' });
  const body = h('div', { class: 'hbody' }, h('div', { class: 'note' }, 'Loading…'));
  const tabBtn = {};
  let cur = 'trades', timer = null, panel = null, openKey = null;
  const short = (a) => a.slice(0, 4) + '…' + a.slice(-4);
  const SCAN = 'https://solscan.io/';
  const mark = () => Object.keys(tabBtn).forEach((k) => { tabBtn[k].className = 'rb' + (k === cur ? ' on' : ''); });
  const closePanel = () => { if (panel) { panel.remove(); panel = null; } body.querySelectorAll('.sel').forEach((r) => r.classList.remove('sel')); };
  const openWallet = async (row, w, width) => {
    closePanel(); openKey = w; row.classList.add('sel');
    panel = h('div', { class: 'wpanel' }, h('div', { class: 'note' }, 'Loading wallet…'));
    if (width) panel.style.width = Math.max(240, width - 2) + 'px';
    row.after(panel);
    const mine = panel;
    try {
      const r = await fetch('/api/sol/' + encodeURIComponent(addr) + '/wallet/' + encodeURIComponent(w)); if (!r.ok) throw new Error();
      const j = await r.json(); if (panel !== mine) return;
      const cp = h('button', { type: 'button', class: 'rb' }, 'Copy wallet'); cp.addEventListener('click', () => { try { navigator.clipboard.writeText(w); cp.textContent = 'Copied'; setTimeout(() => { cp.textContent = 'Copy wallet'; }, 1200); } catch (e) {} });
      const sc = h('a', { class: 'rb', href: SCAN + 'account/' + w, target: '_blank', rel: 'noopener noreferrer nofollow' }, 'Solscan');
      const tile = (lab, val, sub, cls) => h('div', { class: 'wt' }, h('span', null, lab), h('b', { class: cls || '' }, val), sub ? h('i', null, sub) : null);
      const tx = (o) => fmtCompact(o.tok) + ' ' + sym + ' · ' + o.n + ' txn' + (o.n === 1 ? '' : 's');
      mine.textContent = '';
      mine.appendChild(h('div', { class: 'wh' }, h('code', null, short(w)), cp, sc));
      mine.appendChild(h('div', { class: 'wg' },
        tile('Bought', j.bought.n ? fmtUsd(j.bought.usd) : '—', j.bought.n ? tx(j.bought) : 'no recorded buys'),
        tile('Sold', j.sold.n ? fmtUsd(j.sold.usd) : '—', j.sold.n ? tx(j.sold) : 'no recorded sells'),
        tile('PnL', j.pnl == null ? '—' : (j.pnl >= 0 ? '+' : '-') + fmtUsd(Math.abs(j.pnl)), j.pnl == null ? 'needs a recorded buy' : 'sold + holding − bought', j.pnl == null ? '' : j.pnl >= 0 ? 'up' : 'down'),
        tile('Holding now', j.balance == null ? 'Unknown' : fmtCompact(j.balance) + ' ' + sym, j.balance_usd == null ? '' : '≈ ' + fmtUsd(j.balance_usd))));
      mine.appendChild(h('div', { class: 'note' }, 'Based on the trades the screener has recorded' + (j.since ? ' since ' + new Date(j.since).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '') + '. Older trades are not included, so a wallet that bought earlier shows no buy. Holding is read live from the chain.'));
    } catch (e) { if (panel === mine) { mine.textContent = ''; mine.appendChild(h('div', { class: 'note' }, 'Wallet details are not available right now.')); } }
  };
  const tapRow = (row, w, width) => {
    row.classList.add('tap'); row.title = 'Tap to see this wallet';
    row.addEventListener('click', (ev) => { if (ev.target.closest && ev.target.closest('a')) return; if (row.classList.contains('sel')) { closePanel(); openKey = null; } else openWallet(row, w, typeof width === 'function' ? width() : width); });
  };
  async function loadTrades() {
    try {
      const r = await fetch('/api/sol/' + encodeURIComponent(addr) + '/trades'); if (!r.ok) throw new Error();
      const d = await r.json(); if (cur !== 'trades') return;
      body.textContent = ''; panel = null;
      if (!d.trades.length) { body.appendChild(h('div', { class: 'note' }, 'No recent trades were found for this token.')); return; }
      const tbl = h('div', { class: 'ttable' });
      tbl.appendChild(h('div', { class: 'tth' }, h('span', null, 'Time'), h('span', null, 'Type'), h('span', null, 'USD'), h('span', null, 'Amount'), h('span', { class: 'tx' }, 'Tx'), h('span', null, 'Maker')));
      const scroller = h('div', { class: 'tscroll' }, tbl);
      d.trades.forEach((x) => {
        const dt = new Date(x.t), hm = dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
        const day = dt.toDateString() === new Date().toDateString() ? '' : (dt.getMonth() + 1) + '/' + dt.getDate();
        const link = x.s ? h('a', { class: 'txl', href: SCAN + 'tx/' + x.s, target: '_blank', rel: 'noopener noreferrer nofollow', title: 'View this transaction on Solscan', 'aria-label': 'View transaction on Solscan' }, '↗') : h('span', { class: 'txl off' }, '–');
        const row = h('div', { class: 'ttr' }, h('span', { class: 'tm' }, h('b', null, hm), day ? h('i', null, day) : null),
          h('span', { class: 'side ' + (x.side === 'buy' ? 'buy' : 'sell') }, x.side === 'buy' ? 'BUY' : 'SELL'),
          h('b', null, fmtUsd(x.usd)), h('span', null, x.tok == null ? '—' : fmtCompact(x.tok)), link, h('span', { class: 'ha' }, x.w ? short(x.w) : '—'));
        if (x.w) { tapRow(row, x.w, () => scroller.clientWidth); }
        tbl.appendChild(row);
        if (x.w && openKey === x.w && !panel) openWallet(row, x.w, scroller.clientWidth);
      });
      body.appendChild(scroller);
      body.appendChild(h('div', { class: 'note' }, 'Tap a row to see that wallet. Trades come from this token\u2019s main pool as reported by GeckoTerminal, and the screener keeps the ones it has seen. Values are estimates.'));
    } catch (e) { if (cur === 'trades') { body.textContent = ''; body.appendChild(h('div', { class: 'note' }, 'Trades are not available right now.')); } }
  }
  async function loadHolders() {
    try {
      const r = await fetch('/api/sol/' + encodeURIComponent(addr) + '/holders'); if (!r.ok) throw new Error();
      const d = await r.json();
      if (d.count != null && tabBtn.holders) tabBtn.holders.textContent = 'Holders (' + Number(d.count).toLocaleString() + ')';
      if (cur !== 'holders') return;
      body.textContent = ''; panel = null;
      const pf = (p) => (p < 0.1 && p > 0 ? p.toFixed(3) : p.toFixed(2)) + '%';
      if (d.dist && d.dist.top10 != null) {
        const box2 = h('div', { class: 'dcl' });
        box2.appendChild(h('div', { class: 'dct' }, 'SUPPLY CONCENTRATION'));
        box2.appendChild(h('div', { class: 'dcb' }, h('b', null, pf(d.dist.top10)), h('span', null, ' held by the top 10 wallets')));
        [['11–20', d.dist.t11_20], ['21–30', d.dist.t21_30], ['31–40', d.dist.t31_40], ['Everyone else', d.dist.rest]].filter((x) => x[1] != null).forEach(([lab, v]) => box2.appendChild(h('div', { class: 'dcr' }, h('span', null, lab), h('span', { class: 'hp' }, pf(v)))));
        body.appendChild(box2);
      }
      if (!d.top_ok) {
        body.appendChild(h('div', { class: 'note' }, d.count != null || d.dist ? 'The list of top wallets is not available right now. Try again in a minute.' : 'Holder data is not available for this token right now.'));
        return;
      }
      d.top.forEach((x, i) => {
        const row = h('div', { class: 'hrow hr2' }, h('span', { class: 'hn' }, String(i + 1)),
          h('div', { class: 'hmid' }, h('div', { class: 'hl1' }, h('span', { class: 'ha' }, short(x.a))), h('div', { class: 'hl2' }, 'Holds ' + pf(x.pct) + ' · ' + fmtCompact(x.bal) + ' ' + sym)),
          h('div', { class: 'hrt' }, h('b', null, x.usd == null ? fmtCompact(x.bal) : fmtUsd(x.usd))));
        tapRow(row, x.a, () => body.clientWidth);
        body.appendChild(row);
      });
      body.appendChild(h('div', { class: 'note' }, 'Tap a wallet to see what it bought, sold and still holds. The list can include the liquidity pool and, on Pump.fun tokens, the bonding curve. Holder counts and the concentration split come from GeckoTerminal.'));
    } catch (e) { if (cur === 'holders') { body.textContent = ''; body.appendChild(h('div', { class: 'note' }, 'Holders are not available right now.')); } }
  }
  const show = (k) => { closePanel(); cur = k; openKey = null; panel = null; mark(); body.textContent = ''; body.appendChild(h('div', { class: 'note' }, 'Loading…')); if (k === 'trades') loadTrades(); else loadHolders(); };
  const mk = (k, label) => { const b = h('button', { type: 'button', class: 'rb' }, label); b.addEventListener('click', () => show(k)); tabBtn[k] = b; tabs.appendChild(b); };
  mk('trades', 'Trades'); mk('holders', 'Holders');
  const devBox = h('div', { class: 'dcl' }); devBox.hidden = true;
  const loadDev = async () => {
    try {
      const r = await fetch('/api/sol/' + encodeURIComponent(addr) + '/dev'); if (!r.ok) throw new Error();
      const d = await r.json(); if (!devBox.isConnected) return;
      const rows = [];
      const row = (lab, val, cls) => h('div', { class: 'dcr' + (cls ? ' ' + cls : '') }, h('span', null, lab), h('span', { class: 'hp' }, val));
      if (t.dd && t.dd.paid) { const days = t.dd.at ? Math.max(0, Math.floor((Date.now() - t.dd.at) / 86400e3)) : null; rows.push(row('DexData Paid', days == null ? 'Yes' : days < 1 ? 'Today' : days + 'd ago')); }
      if (d.dev) {
        const pc = d.dev_pct;
        rows.push(row('Dev holds now', pc == null ? 'Unknown' : pc <= 0 ? 'None' : (pc < 0.01 ? '<0.01' : pc.toFixed(2)) + '%'));
      }
      if (d.burned_pct != null) rows.push(row('Supply burned', d.burned_pct <= 0 ? 'None' : (d.burned_pct < 0.01 ? '<0.01' : d.burned_pct.toFixed(2)) + '%'));
      if (d.supply != null) rows.push(row('Supply', fmtCompact(d.supply)));
      const DEXN = { pumpswap: 'PumpSwap', pumpfun: 'Pump.fun', raydium: 'Raydium', meteora: 'Meteora', orca: 'Orca', whirlpool: 'Orca', fluxbeam: 'FluxBeam', moonshot: 'Moonshot', launchlab: 'LaunchLab', heaven: 'Heaven', bonk: 'LetsBonk.fun' };
      const dx = String(t.dex || '').toLowerCase();
      if (dx) rows.push(row('Exchange', DEXN[dx] || dx.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())));
      const lp = /pump$/.test(addr) || dx === 'pumpfun' ? 'Pump.fun' : /bonk$/.test(addr) ? 'LetsBonk.fun' : '';
      if (lp) rows.push(row('Launchpad', lp));
      if (d.dev) {
        const dr = row('Dev wallet', short(d.dev), 'devrow');
        dr.firstChild.textContent = 'Dev wallet · tap';
        tapRow(dr, d.dev, () => devBox.clientWidth);
        rows.push(dr);
      }
      if (!rows.length) return;
      devBox.textContent = '';
      devBox.appendChild(h('div', { class: 'dct' }, 'TOKEN & DEV'));
      rows.forEach((x) => devBox.appendChild(x));
      if (d.dev) devBox.appendChild(h('div', { class: 'note' }, 'The dev is the wallet that created the token on Pump.fun, read from the chain. Dev wallets that sold earlier, or funded other wallets, are not tracked here.'));
      devBox.hidden = false;
    } catch (e) {}
  };
  wrap.appendChild(devBox); wrap.appendChild(tabs); wrap.appendChild(body);
  loadDev();
  show('trades');
  fetch('/api/sol/' + encodeURIComponent(addr) + '/holders').then((r) => (r.ok ? r.json() : null)).then((d) => { if (d && d.count != null && tabBtn.holders) tabBtn.holders.textContent = 'Holders (' + Number(d.count).toLocaleString() + ')'; }).catch(() => {});
  timer = setInterval(() => { if (!wrap.isConnected || openId !== 'sol:' + addr) { clearInterval(timer); return; } if (cur === 'trades' && !panel) loadTrades(); }, 30000);
  return wrap;
}
async function openSol(addr) {
  openId = 'sol:' + addr; setHash('sol:' + addr);
  const m = $('#modal');
  m.hidden = false; m.textContent = '';
  m.appendChild(h('div', { class: 'sheet' }, h('div', { class: 'empty' }, 'Loading…')));
  let t;
  try {
    const r = await fetch('/api/sol/' + encodeURIComponent(addr));
    if (r.status === 404) throw new Error('No Solana trading pair was found for that address.');
    if (!r.ok) throw new Error('Solana data is not available right now. Try again in a minute.');
    t = await r.json();
  } catch (e) { if (openId === 'sol:' + addr) { m.textContent = ''; m.appendChild(h('div', { class: 'sheet' }, closeBtn(), h('div', { class: 'empty' }, e.message || 'Could not load this token.'))); } return; }
  if (openId !== 'sol:' + addr) return;
  const sheet = h('div', { class: 'sheet' });
  sheet.appendChild(closeBtn());
  if (t.banner) sheet.appendChild(bannerEl(t.banner));
  sheet.appendChild(h('div', { class: 'who' }, avatar({ sym: t.sym, img: t.img }), h('div', { class: 'nm' }, h('div', { class: 'symline' }, h('h2', null, t.sym), socLinks(t.links), h('span', { class: 'tag' }, 'SOL'), t.pump ? h('span', { class: 'tag pf' }, 'PUMP') : null, ddBadge(t.dd)), h('div', { class: 'sub' }, t.name))));
  sheet.appendChild(h('div', { class: 'big' }, fmtPrice(t.price_usd)));
  const c24 = t.wins['24h'].chg;
  sheet.appendChild(h('div', { class: pctClass(c24) }, c24 == null ? '24h change not available' : '24h ' + fmtPct(c24)));
  sheet.appendChild(chartBox('/api/sol/' + encodeURIComponent(addr) + '/chart', t.candles || [], [], t.tf || '15m', null, false, false, true));
  sheet.appendChild(h('div', { class: 'grid2' },
    box('MARKET CAP', t.mcap ? fmtUsd(t.mcap) : t.fdv ? fmtUsd(t.fdv) + ' (FDV)' : '—'),
    box('LIQUIDITY', t.liq == null ? '—' : fmtUsd(t.liq)),
    box('VOLUME 24H', t.wins['24h'].vol == null ? '—' : fmtUsd(t.wins['24h'].vol)),
    box('PAIR AGE', t.created ? fmtAge(Math.max(0, Date.now() - t.created) / 3600e3) : '—'),
    box('DEX', (t.dex || '—') + (t.quote ? ' · ' + t.sym + '/' + t.quote : '')),
    box('PAIRS FOUND', String(t.pairs))));
  const act = h('div', { class: 'solact' });
  act.appendChild(h('div', { class: 'ititle' }, 'ACTIVITY'));
  [['5m', '5M'], ['1h', '1H'], ['6h', '6H'], ['24h', '24H']].forEach(([k, lab]) => {
    const w = t.wins[k], tot = w.buys + w.sells, gb = tot > 0 ? w.buys / tot : 0.5;
    const g = h('i', { class: 'g' }), r = h('i', { class: 'r' });
    g.style.flexGrow = String(Math.max(gb, 0.03)); r.style.flexGrow = String(Math.max(1 - gb, 0.03));
    act.appendChild(h('div', { class: 'swr' }, h('b', null, lab), h('span', { class: pctClass(w.chg) }, w.chg == null ? '—' : fmtPct(w.chg)), h('span', null, tot + ' txns'), h('span', null, w.vol == null ? '—' : fmtUsd(w.vol)), h('div', { class: 'abar' }, g, r)));
  });
  act.appendChild(h('div', { class: 'note' }, 'Green is buys, red is sells (transaction counts).'));
  sheet.appendChild(act);
  sheet.appendChild(solBox(t));
  const copy = h('button', { class: 'btn ghost', type: 'button' }, 'Copy');
  copy.addEventListener('click', () => { try { navigator.clipboard.writeText(t.addr); copy.textContent = 'Copied'; } catch (e) { copy.textContent = 'Select manually'; } });
  sheet.appendChild(h('div', { class: 'ca' }, h('code', null, t.addr), copy));
  if (t.pump && SOL_RE.test(t.addr)) sheet.appendChild(h('div', { class: 'actions' }, h('a', { class: 'btn ghost', href: 'https://pump.fun/coin/' + t.addr, target: '_blank', rel: 'noopener noreferrer nofollow' }, 'Open on Pump.fun')));
  m.textContent = ''; m.appendChild(sheet);
}
