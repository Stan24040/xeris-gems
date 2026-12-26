(function () {
  'use strict';
  var $ = function (s) { return document.querySelector(s); };
  var key = '';
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function say(t) { $('#status').textContent = t; }
  async function api(path, body) {
    var r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-key': key }, body: JSON.stringify(body || {}) });
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(j.error || ('Error ' + r.status));
    return j;
  }
  // Pick a picture, crop it to the wanted shape in the browser and send it to the site.
  function uploader(label, w, h, getId, kind, done) {
    var wrap = el('div', 'acts');
    var btn = el('button', 'btn ghost', label); btn.type = 'button';
    var f = el('input'); f.type = 'file'; f.accept = 'image/*'; f.style.display = 'none';
    btn.onclick = function () { f.click(); };
    f.onchange = function () {
      var file = f.files && f.files[0]; f.value = '';
      if (!file) return;
      say('Preparing picture...');
      var rd = new FileReader();
      rd.onerror = function () { say('Could not read that picture'); };
      rd.onload = function () {
        var im = new Image();
        im.onerror = function () { say('That file is not a picture this browser can open'); };
        im.onload = async function () {
          try {
            var c = document.createElement('canvas'); c.width = w; c.height = h;
            var g = c.getContext('2d');
            var sc = Math.max(w / im.width, h / im.height), dw = im.width * sc, dh = im.height * sc;
            g.fillStyle = '#0b0d12'; g.fillRect(0, 0, w, h);
            g.drawImage(im, (w - dw) / 2, (h - dh) / 2, dw, dh);
            var data = '';
            [0.9, 0.78, 0.65, 0.5].some(function (q) { data = c.toDataURL('image/jpeg', q).split(',')[1] || ''; return data.length < 420 * 1024; });
            await api('/api/admin/upload', { id: getId(), kind: kind, data: data });
            say('Picture saved'); done();
          } catch (e) { say(e.message); }
        };
        im.src = rd.result;
      };
      rd.readAsDataURL(file);
    };
    wrap.appendChild(btn); wrap.appendChild(f);
    return wrap;
  }
  function linkLine(label, u) {
    var p = el('p', null, label + ': ');
    if (u && /^https:\/\//.test(u)) { var a = el('a', null, u); a.href = u; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; p.appendChild(a); }
    else p.appendChild(document.createTextNode('(none)'));
    return p;
  }
  function render(data) {
    var out = $('#out'); out.textContent = '';
    out.appendChild(el('h2', null, 'Pending requests (' + data.pending.length + ')'));
    if (!data.pending.length) out.appendChild(el('p', 'desc', 'Nothing waiting.'));
    data.pending.forEach(function (e) {
      var c = el('div', 'card');
      c.appendChild(el('p', null, e.sym + ' (' + e.name + ')'));
      c.appendChild(el('p', 'desc', 'Contract: ' + e.id));
      c.appendChild(el('p', 'desc', 'Creator: ' + (e.creator || 'unknown')));
      c.appendChild(linkLine('Website', e.proposed.website));
      c.appendChild(linkLine('X', e.proposed.x));
      c.appendChild(linkLine('Telegram', e.proposed.telegram));
      if (e.banner) {
        c.appendChild(el('p', 'desc', 'New banner picture:'));
        var pv = el('img'); pv.alt = ''; pv.style.cssText = 'width:100%;aspect-ratio:3/1;object-fit:cover;border-radius:10px;background:#12151d';
        c.appendChild(pv);
        api('/api/admin/pending-image', { id: e.id }).then(function (j) { pv.src = j.data; }).catch(function () {});
      }
      var acts = el('div', 'acts');
      var ok = el('button', 'btn', 'Approve'); var no = el('button', 'btn ghost', 'Reject');
      ok.type = no.type = 'button';
      ok.onclick = async function () { try { await api('/api/admin/approve', { id: e.id }); say('Approved ' + e.sym); load(); } catch (x) { say(x.message); } };
      no.onclick = async function () { try { await api('/api/admin/reject', { id: e.id }); say('Rejected ' + e.sym); load(); } catch (x) { say(x.message); } };
      acts.appendChild(ok); acts.appendChild(no); c.appendChild(acts); out.appendChild(c);
    });
    renderBoosts(data);
    out.appendChild(el('h2', null, 'Set links directly'));
    var sel = el('select'); var setList = (data.coins || []).concat(data.tokens); setList.forEach(function (t) { var o = el('option', null, t.sym + ' - ' + t.id); o.value = t.id; sel.appendChild(o); });
    out.appendChild(sel);
    var w = el('input'), x = el('input'), g = el('input'), bx = el('input');
    bx.placeholder = 'XRS banner image link (https://...)'; bx.maxLength = 500; bx.autocomplete = 'off';
    w.placeholder = 'Website (https://...)'; x.placeholder = 'X (https://x.com/... or @name)'; g.placeholder = 'Telegram (https://t.me/...)';
    [w, x, g].forEach(function (i) { i.maxLength = 200; i.autocomplete = 'off'; });
    var bxl = el('label', null, 'Banner image link');
    var bxu = uploader('Upload XRS banner picture (cropped to 1500 x 500)', 1500, 500, function () { return 'xrs'; }, 'banner', function () { load('xrs'); });
    function fill() {
      var t = setList.filter(function (q) { return q.id === sel.value; })[0];
      var l = (t && t.links) || {};
      w.value = l.website || ''; x.value = l.x || ''; g.value = l.telegram || '';
      bx.value = (t && t.banner) || ''; bxl.style.display = bx.style.display = bxu.style.display = sel.value === 'xrs' ? '' : 'none';
    }
    sel.onchange = fill; fill();
    out.appendChild(el('label', null, 'Website')); out.appendChild(w);
    out.appendChild(el('label', null, 'X')); out.appendChild(x);
    out.appendChild(el('label', null, 'Telegram')); out.appendChild(g);
    out.appendChild(bxl); out.appendChild(bx);
    out.appendChild(bxu);
    out.appendChild(el('p', 'desc', 'Saving replaces this token\'s manual links. Leave all empty to remove them (links found in the token description stay).'));
    var save = el('button', 'btn', 'Save'); save.type = 'button';
    save.onclick = async function () {
      try { await api('/api/admin/set', { id: sel.value, website: w.value, x: x.value, telegram: g.value, banner: bx.value }); say('Saved'); load(sel.value); } catch (e) { say(e.message); }
    };
    out.appendChild(el('div', 'acts')).appendChild(save);
    out.appendChild(el('h2', null, 'Edit token info'));
    var sel2 = el('select'); data.tokens.forEach(function (t) { var o = el('option', null, t.sym + ' - ' + t.id + (t.edited ? ' (edited)' : '')); o.value = t.id; sel2.appendChild(o); });
    out.appendChild(sel2);
    var nm = el('input'), sy = el('input'), im = el('input'), bn = el('input'), ds = el('textarea');
    bn.placeholder = 'Banner image link (https://...)'; bn.maxLength = 500; bn.autocomplete = 'off';
    nm.placeholder = 'Name'; sy.placeholder = 'Ticker'; im.placeholder = 'Logo image link (https://...)'; ds.placeholder = 'Description';
    nm.maxLength = 60; sy.maxLength = 16; im.maxLength = 500; ds.maxLength = 500; ds.rows = 4;
    [nm, sy, im, ds].forEach(function (i) { i.autocomplete = 'off'; });
    function fill2() {
      var t = data.tokens.filter(function (q) { return q.id === sel2.value; })[0] || {};
      nm.value = t.name || ''; sy.value = t.sym || ''; im.value = t.img || ''; bn.value = t.banner || ''; ds.value = t.desc || '';
    }
    sel2.onchange = fill2; fill2();
    out.appendChild(el('label', null, 'Name')); out.appendChild(nm);
    out.appendChild(el('label', null, 'Ticker')); out.appendChild(sy);
    out.appendChild(el('label', null, 'Logo image link')); out.appendChild(im);
    out.appendChild(el('label', null, 'Banner image link (wide picture at the top of the token page)')); out.appendChild(bn);
    out.appendChild(uploader('Upload banner picture (cropped to 1500 x 500)', 1500, 500, function () { return sel2.value; }, 'banner', function () { load(sel2.value); }));
    out.appendChild(uploader('Upload logo picture (cropped to 256 x 256)', 256, 256, function () { return sel2.value; }, 'logo', function () { load(sel2.value); }));
    out.appendChild(el('label', null, 'Description')); out.appendChild(ds);
    out.appendChild(el('p', 'desc', 'Saving shows your text on the site instead of what is on chain. Empty fields keep the on-chain value. Reset removes all your edits for this token.'));
    var save2 = el('button', 'btn', 'Save info'); save2.type = 'button';
    var reset2 = el('button', 'btn ghost', 'Reset to on-chain'); reset2.type = 'button';
    save2.onclick = async function () {
      try { await api('/api/admin/override', { id: sel2.value, name: nm.value, sym: sy.value, img: im.value, banner: bn.value, desc: ds.value }); say('Saved'); load(sel2.value); } catch (e) { say(e.message); }
    };
    reset2.onclick = async function () {
      try { await api('/api/admin/override', { id: sel2.value, reset: true }); say('Reset'); load(sel2.value); } catch (e) { say(e.message); }
    };
    var acts2 = el('div', 'acts'); acts2.appendChild(save2); acts2.appendChild(reset2); out.appendChild(acts2);
    if (arguments[1]) { sel.value = arguments[1]; fill(); sel2.value = arguments[1]; fill2(); }
  }
  function renderBoosts(data) {
    var out = $('#out');
    out.appendChild(el('h2', null, 'Boosts'));
    out.appendChild(el('p', 'desc', 'Boosted tokens rank at the top of Trending, bigger boost first. Boosts on the same token add up and end on their own.'));
    var bs = data.boosts || [];
    if (!bs.length) out.appendChild(el('p', 'desc', 'No active boosts.'));
    bs.forEach(function (b) {
      var c = el('div', 'card');
      var mins = Math.max(0, Math.round((b.until - Date.now()) / 60000));
      c.appendChild(el('p', null, b.sym + ' - ' + b.mult + 'x boost'));
      c.appendChild(el('p', 'desc', 'Ends in ' + Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm'));
      var rm = el('button', 'btn ghost', 'Remove boost'); rm.type = 'button';
      rm.onclick = async function () { try { await api('/api/admin/boost-clear', { id: b.id }); say('Boost removed'); load(); } catch (e) { say(e.message); } };
      c.appendChild(el('div', 'acts')).appendChild(rm); out.appendChild(c);
    });
    var sel = el('select'); data.tokens.forEach(function (t) { var o = el('option', null, t.sym + ' - ' + t.id); o.value = t.id; sel.appendChild(o); });
    var pk = el('select'); (data.packs || []).forEach(function (p, i) { var o = el('option', null, p.mult + 'x for ' + p.hours + ' hours (' + p.xrs + ' XRS)'); o.value = String(i); pk.appendChild(o); });
    var mult = el('input'), hrs = el('input');
    mult.type = hrs.type = 'number'; mult.placeholder = 'Boost size (1 to 10000)'; hrs.placeholder = 'Hours (1 to 720)';
    function fillPack() { var p = (data.packs || [])[+pk.value]; if (p) { mult.value = p.mult; hrs.value = p.hours; } }
    pk.onchange = fillPack; fillPack();
    out.appendChild(el('label', null, 'Token')); out.appendChild(sel);
    out.appendChild(el('label', null, 'Pack')); out.appendChild(pk);
    out.appendChild(el('label', null, 'Boost size')); out.appendChild(mult);
    out.appendChild(el('label', null, 'Hours')); out.appendChild(hrs);
    var go = el('button', 'btn', 'Give boost'); go.type = 'button';
    go.onclick = async function () { try { await api('/api/admin/boost', { id: sel.value, mult: mult.value, hours: hrs.value }); say('Boost added'); load(); } catch (e) { say(e.message); } };
    out.appendChild(el('div', 'acts')).appendChild(go);
  }
  function renderStats(s) {
    var out = $('#out'), box = el('div', 'stx');
    box.appendChild(el('h2', null, 'Site stats'));
    var g = el('div', 'stg');
    function tile(label, big, sub) { var t = el('div', 'stt'); t.appendChild(el('span', null, label)); t.appendChild(el('b', null, String(big))); if (sub) t.appendChild(el('i', null, sub)); g.appendChild(t); }
    tile('Online now', s.online, 'last 5 min');
    tile('Visitors today', s.today.visitors, s.today.views + ' page loads');
    tile('Yesterday', s.yesterday.visitors, s.yesterday.views + ' page loads');
    tile('Last 7 days', s.week.visitors, s.week.views + ' page loads');
    tile('Last 30 days', s.month.visitors, s.month.views + ' page loads');
    box.appendChild(g);
    var max = 1; s.days.forEach(function (d) { if (d.visitors > max) max = d.visitors; });
    var bars = el('div', 'stb');
    s.days.forEach(function (d) { var b = el('div', 'sbar'); b.style.height = Math.max(3, Math.round(d.visitors / max * 100)) + '%'; b.title = d.day + ': ' + d.visitors + ' visitors, ' + d.views + ' page loads'; bars.appendChild(b); });
    box.appendChild(bars);
    box.appendChild(el('p', 'desc', 'Daily visitors, last 30 days (oldest on the left). A visitor is counted once per day. The 7 and 30 day totals add up the daily counts, so someone who comes back on 3 days counts 3 times.'));
    box.appendChild(el('h2', null, 'Most opened tokens (7 days)'));
    if (!s.topTokens.length) box.appendChild(el('p', 'desc', 'No token views yet.'));
    s.topTokens.forEach(function (t, i) { box.appendChild(el('p', 'stl', (i + 1) + '. ' + t.sym + (t.name ? ' (' + t.name + ')' : '') + ' - ' + t.views + (t.views === 1 ? ' visitor' : ' visitors'))); });
    box.appendChild(el('h2', null, 'Where visitors came from (7 days)'));
    if (!s.referrers.length) box.appendChild(el('p', 'desc', 'No outside links yet. Visits from apps like X or Telegram often show no source.'));
    s.referrers.forEach(function (r) { box.appendChild(el('p', 'stl', r.host + ' - ' + r.views)); });
    if (!s.db) box.appendChild(el('p', 'desc', 'The database is not connected, so these numbers reset whenever the site restarts.'));
    out.insertBefore(box, out.firstChild);
  }
  async function load(keep) {
    key = $('#key').value;
    if (!key) { say('Enter the admin key'); return; }
    say('Loading...');
    try { var d = await api('/api/admin/list'); render(d, typeof keep === 'string' ? keep : null); try { renderStats(await api('/api/admin/stats')); } catch (e2) {} say(''); }
    catch (e) { say(e.message); }
  }
  $('#load').addEventListener('click', function () { load(); });
})();
