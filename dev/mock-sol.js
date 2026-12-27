// Fake DexScreener + GeckoTerminal for local tests: node dev/mock-sol.js (port 9200)
const http = require('http');
const A = '9Qdrfn6vuDoLBiANZRWEvmvKZPEwCANhjfB3cUZwpump';
const pair = { chainId: 'solana', dexId: 'pumpswap', url: 'https://dexscreener.com/solana/pairmock', pairAddress: 'PairMockAddressxxxxxxxxxxxxxxxxxxxxxxxxx1', baseToken: { address: A, name: 'DexData.org', symbol: 'DEXDATA' }, quoteToken: { symbol: 'SOL' }, priceUsd: '0.0001831', txns: { m5: { buys: 3, sells: 5 }, h1: { buys: 120, sells: 90 }, h6: { buys: 900, sells: 800 }, h24: { buys: 4000, sells: 3500 } }, volume: { m5: 900, h1: 20000, h6: 90000, h24: 443000 }, priceChange: { m5: -0.4, h1: 1.2, h6: -12.9, h24: 16.2 }, liquidity: { usd: 60000 }, fdv: 168000, marketCap: 168000, pairCreatedAt: Date.now() - 30 * 86400e3, info: { imageUrl: 'https://dd.dexscreener.com/x.png', websites: [{ url: 'https://dexdata.org' }], socials: [{ type: 'twitter', url: 'https://x.com/dexdata' }, { type: 'telegram', url: 'https://t.me/dexdata' }] } };
const pool = (n, sym, mc, ch) => ({ id: 'solana_p' + n, attributes: { name: sym + ' / SOL', base_token_price_usd: String(0.0001 * n), market_cap_usd: String(mc), fdv_usd: String(mc), reserve_in_usd: '20000', volume_usd: { h24: String(mc * 3), h6: String(mc) }, price_change_percentage: { h1: '2', h6: String(ch), h24: String(ch * 2) }, pool_created_at: new Date(Date.now() - n * 3600e3).toISOString() }, relationships: { base_token: { data: { id: 'solana_Tok' + n + 'MockAddressxxxxxxxxxxxxxxxxxxxxxx'.slice(0, 29) + (n % 2 ? 'pump' : 'abcd') } } } });
const inc = (n, sym) => ({ id: 'solana_Tok' + n + 'MockAddressxxxxxxxxxxxxxxxxxxxxxx'.slice(0, 29) + (n % 2 ? 'pump' : 'abcd'), type: 'token', attributes: { address: ('Tok' + n + 'MockAddressxxxxxxxxxxxxxxxxxxxxxx').slice(0, 29) + (n % 2 ? 'pump' : 'abcd'), name: sym + ' coin', symbol: sym, image_url: 'https://assets.geckoterminal.com/x.png' } });
const syms = ['HAPPYFEET', 'CRYPTOKOIN', 'TRUMP250', 'MOON'];
const list = { data: syms.map((s, i) => pool(i + 1, s, 40000 + i * 9000, 120 - i * 80)), included: syms.map((s, i) => inc(i + 1, s)) };
const W = (n) => ('Wa11et' + n + 'MockAddressxxxxxxxxxxxxxxxxxxxxxxxxxxx').slice(0, 44);
http.createServer((req, res) => {
  if (req.method === 'POST') { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const q = JSON.parse(b || '{}'); const ok = (r) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: r })); };
    if (q.method === 'getTokenSupply') return ok({ value: { uiAmount: 918500000 } });
    if (q.method === 'getTokenLargestAccounts') return ok({ value: Array.from({ length: 12 }, (_, i) => ({ address: 'TokAcc' + i + 'x'.repeat(30), uiAmount: 90000000 / (i + 1) })) });
    if (q.method === 'getAccountInfo') { const b = Buffer.alloc(150); Buffer.from(W(9), 'utf8'); require('crypto').createHash('sha256').update('creator').digest().copy(b, 49); return ok({ value: { data: [b.toString('base64'), 'base64'] } }); }
    if (q.method === 'getTokenAccountsByOwner') return ok({ value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmount: 2500000 } } } } } }] });
    if (q.method === 'getMultipleAccounts') return ok({ value: q.params[0].map((_, i) => ({ data: { parsed: { info: { owner: W(i + 1) } } } })) });
    ok(null); }); return; }
  const u = new URL(req.url, 'http://x'), p = u.pathname; const send = (o, c) => { res.writeHead(c || 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (p === '/latest/dex/tokens/' + A) return send({ pairs: [pair] });
  if (p.startsWith('/latest/dex/')) return send({ pairs: null });
  if (/\/pools\/[^/]+\/trades/.test(p)) return send({ data: Array.from({ length: 40 }, (_, i) => { const buy = i % 3 !== 0; return { attributes: { block_timestamp: new Date(Date.now() - i * 47000).toISOString(), kind: buy ? 'buy' : 'sell', tx_hash: ('5' + 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'.repeat(2)).slice(0, 70 + (i % 5)), tx_from_address: W(i % 9 + 1), volume_in_usd: String(20 + i * 13.7), from_token_address: buy ? 'So11111111111111111111111111111111111111112' : A, to_token_address: buy ? A : 'So11111111111111111111111111111111111111112', from_token_amount: buy ? '0.4' : String(120000 + i * 900), to_token_amount: buy ? String(90000 + i * 1300) : '0.3' } }; }) });
  if (/\/tokens\/[^/]+\/info/.test(p)) return send({ data: { attributes: { holders: { count: 7421, distribution_percentage: { top_10: '38.4', '11_20': '9.1', '21_30': '5.3', '31_40': '3.9', rest: '43.3' } } } } });
  if (/\/ohlcv\//.test(p)) { const l = []; let px = 0.00018; for (let i = 0; i < 120; i++) { const o = px; px = o * (1 + (Math.random() - 0.5) * 0.08); l.push([Math.floor(Date.now() / 1000) - (120 - i) * 900, o, Math.max(o, px) * 1.01, Math.min(o, px) * 0.99, px, 500 + Math.random() * 3000]); } return send({ data: { attributes: { ohlcv_list: l.reverse() } } }); }
  if (/\/dexes\/pump-fun\/pools/.test(p)) return send(list);
  if (/\/dexes\//.test(p)) return send({}, 404);
  if (/trending_pools|new_pools/.test(p)) return send(list);
  send({}, 404);
}).listen(9200);
