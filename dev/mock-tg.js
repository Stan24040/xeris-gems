// Tiny fake Telegram API for testing the buy bot: node dev/mock-tg.js
const http = require('http');
const queue = [], sent = [];
let uid = 100;
http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    let j = {}; try { j = JSON.parse(b || '{}'); } catch (e) {}
    if (req.url === '/_push') { queue.push(Object.assign({ update_id: ++uid }, j)); return send({ ok: true }); }
    if (req.url === '/_sent') return send(sent);
    const m = /^\/bot[^/]+\/(\w+)$/.exec(req.url);
    if (!m) return send({ ok: false });
    if (m[1] === 'getMe') return send({ ok: true, result: { id: 1, username: 'TestBuyBot' } });
    if (m[1] === 'getChatMember') return send({ ok: true, result: { status: j.user_id === 1 ? 'administrator' : 'member' } });
    if (m[1] === 'sendPhoto') { if (process.env.MOCK_REJECT_PHOTO) return send({ ok: false, error_code: 400, description: 'Bad Request: failed to get HTTP URL content' }); sent.push(Object.assign({ _photo: true }, j)); return send({ ok: true, result: { message_id: sent.length, photo: [{ file_id: 'small' }, { file_id: 'FILEID123' }] } }); }
    if (m[1] === 'sendMessage' && process.env.MOCK_REJECT_EMOJI && String(j.text).includes('tg-emoji')) return send({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" });
    if (m[1] === 'sendMessage') { sent.push(j); return send({ ok: true, result: { message_id: sent.length } }); }
    if (m[1] === 'getUpdates') { const out = queue.splice(0); if (out.length) return send({ ok: true, result: out }); return setTimeout(() => send({ ok: true, result: [] }), 400); }
    send({ ok: true, result: true });
  });
}).listen(9300, () => console.log('mock tg on 9300'));
