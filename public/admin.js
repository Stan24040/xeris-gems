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
      var acts = el('div', 'acts');
      var ok = el('button', 'btn', 'Approve'); var no = el('button', 'btn ghost', 'Reject');
      ok.type = no.type = 'button';
      ok.onclick = async function () { try { await api('/api/admin/approve', { id: e.id }); say('Approved ' + e.sym); load(); } catch (x) { say(x.message); } };
      no.onclick = async function () { try { await api('/api/admin/reject', { id: e.id }); say('Rejected ' + e.sym); load(); } catch (x) { say(x.message); } };
      acts.appendChild(ok); acts.appendChild(no); c.appendChild(acts); out.appendChild(c);
    });
    out.appendChild(el('h2', null, 'Set links directly'));
    var sel = el('select'); data.tokens.forEach(function (t) { var o = el('option', null, t.sym + ' - ' + t.id); o.value = t.id; sel.appendChild(o); });
    out.appendChild(sel);
    var w = el('input'), x = el('input'), g = el('input');
    w.placeholder = 'Website (https://...)'; x.placeholder = 'X (https://x.com/... or @name)'; g.placeholder = 'Telegram (https://t.me/...)';
    [w, x, g].forEach(function (i) { i.maxLength = 200; i.autocomplete = 'off'; });
    function fill() {
      var t = data.tokens.filter(function (q) { return q.id === sel.value; })[0];
      var l = (t && t.links) || {};
      w.value = l.website || ''; x.value = l.x || ''; g.value = l.telegram || '';
    }
    sel.onchange = fill; fill();
    out.appendChild(el('label', null, 'Website')); out.appendChild(w);
    out.appendChild(el('label', null, 'X')); out.appendChild(x);
    out.appendChild(el('label', null, 'Telegram')); out.appendChild(g);
    out.appendChild(el('p', 'desc', 'Saving replaces this token\'s manual links. Leave all empty to remove them (links found in the token description stay).'));
    var save = el('button', 'btn', 'Save'); save.type = 'button';
    save.onclick = async function () {
      try { await api('/api/admin/set', { id: sel.value, website: w.value, x: x.value, telegram: g.value }); say('Saved'); load(sel.value); } catch (e) { say(e.message); }
    };
    out.appendChild(el('div', 'acts')).appendChild(save);
    if (arguments[1]) { sel.value = arguments[1]; fill(); }
  }
  async function load(keep) {
    key = $('#key').value;
    if (!key) { say('Enter the admin key'); return; }
    say('Loading...');
    try { var d = await api('/api/admin/list'); render(d, typeof keep === 'string' ? keep : null); say(''); }
    catch (e) { say(e.message); }
  }
  $('#load').addEventListener('click', function () { load(); });
})();
