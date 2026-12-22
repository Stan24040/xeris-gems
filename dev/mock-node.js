'use strict';
// Mock of the Xeris mainnet node endpoints used by the screener (for local testing only).
const http = require('http');
const T0 = Date.now();
const SLOT_MS = 400, BASE = 730000;
const curSlot = () => BASE + Math.floor((Date.now() - T0) / SLOT_MS);
const age = (h) => curSlot() - Math.floor(h * 3600e3 / SLOT_MS);

const mk = (id, sym, name, createdH, collected, trades, extra) => Object.assign({
  id, sym, name, created_slot: age(createdH), xrs_collected: collected, trade_count: trades, fees: collected * 0.0077 / 0.9823 * 1,
  finalized: false, dex_pool_id: null, vesting: false,
}, extra || {});
const toks = {
  'lfg-08hrnrmqmm': mk('lfg-08hrnrmqmm', 'LFG', 'Lets Go', 30, 1.5e15, 500),               // near graduation
  'new-aaaaaaaa11': mk('new-aaaaaaaa11', 'NEW', 'Brand New', 0.5, 2e13, 12),                  // new
  'twax-0mjttf5aik': mk('twax-0mjttf5aik', 'TWAX', 'Together We Are', 200, 2e15, 900, { finalized: true, dex_pool_id: 'lp_twax-0mjttf5aik_xrs_pool' }),
  'vest-bbbbbbbb22': mk('vest-bbbbbbbb22', 'VST', 'Vesting Coin', 80, 3e14, 70, { vesting: true }),
  'grad-cccccccc33': mk('grad-cccccccc33', 'GRD', 'About To Grad', 5, 1.97e15, 300),          // will graduate mid-test
};
let reqs = 0;
function state(t) {
  return { Launchpad: {
    created_slot: t.created_slot, creator: ('CreatorAddr' + (t.sym === 'NEW' ? 'LFG' : t.sym) + 'x'.repeat(40)).slice(0, 44), creator_reward_bps: 100, creator_rewards_accrued: 0, description: 'Mock token ' + t.name + ' <script>alert(1)</script>',
    dex_liquidity_supply: 4e17, dex_pool_id: t.dex_pool_id, finalized: t.finalized, image_url: t.sym === 'LFG' ? 'https://example.com/lfg.png' : 'javascript:alert(1)',
    name: t.name, sale_supply: 6e17, symbol: t.sym, target_liquidity_xrs: 2e15, token_id: 'lp_' + t.id,
    tokens_remaining: 6e17 - t.xrs_collected * 100, total_supply: 1e18, trade_count: t.trade_count,
    vesting_cliff_hours: 0, vesting_daily_unlock_pct: 10, vesting_enabled: t.vesting, vesting_max_sell_pct: 25,
    virtual_token_reserve: 1.2e18, virtual_xrs_reserve: 4e15, xeris_fees_accrued: t.fees, xrs_collected: t.xrs_collected } };
}
function tick() {
  reqs++;
  for (const t of Object.values(toks)) {
    if (t.finalized) continue;
    t.xrs_collected += 3e11; t.trade_count += 1; t.fees += 3e11 * 0.0077 / 0.9823;
  }
  if (reqs > 40) { const g = toks['grad-cccccccc33']; g.finalized = true; g.dex_pool_id = 'lp_grad-cccccccc33_xrs_pool'; }
}
setInterval(tick, 700);
let poolShift = 0;
setInterval(() => { poolShift += 5e11; }, 700);

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const send = (o, code) => { res.writeHead(code || 200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (p === '/v2/contracts' && process.env.FAIL_PAGE2 && u.searchParams.get('after')) return send({error:'bad'}, 400);
  if (p === '/v2/contracts') {
    const list = Object.values(toks).map((t) => ({ contract_id: t.id, created_slot: t.created_slot, is_active: true, owner: 'o', type: 'Launchpad' }));
    list.push({ contract_id: 'xrs-xusdc-mainnet-v1', created_slot: 1, is_active: true, owner: 'o', type: 'Swap' });
    return send({ success: true, count: list.length, contracts: list, next_after: 'xrs-xusdc-mainnet-v1' });
  }
  const am = p.match(/^\/token\/accounts\/(CreatorAddr[A-Za-z0-9]+)$/);
  if (am) return send({ accounts: Object.values(toks).filter((t) => am[1].startsWith('CreatorAddr' + (t.sym === 'NEW' ? 'LFG' : t.sym))).map((t) => ({ token_id: 'lp_' + t.id, balance: 5e15 })) });
  if (p === '/tokens') return send({ count: 2, tokens: Object.values(toks).map((t) => ({ token_id: 'lp_' + t.id })).concat([{ token_id: 'xeris_usdc' }]) });
  { const m = /^\/v2\/token\/([^/]+)\/holders$/.exec(p); if (m) return send({ holder_count: 3, holders: [{ address: '2BSQNxacMfdQoJ8aay1svxR6T1cHYWgaBga22ciEB1FE', balance: 414911634007371 }, { address: '2D7zUZqB4p1gGE5k6w2t363MsuNuyZfvC5RR7wjdt4g2', balance: 7605983071915368 }, { address: '2FACMtkZAnwvtr1R1L9XU5ZqfhtLLntGGyV89Mimfjtu', balance: 24645162672256032 }], next_after: null, success: true, token_id: m[1] }); }
  if (p === '/market/supply') return send({ schema_version: '2', status: 'ready', supply: { status: 'available', decimals: 9, circulating_raw: '204161510295257776', total_emitted_raw: '7498141488538872', wrapped_supply_raw: '12409175883362115' }, market: { symbol: 'XRS' }, mining: { total_mined_raw: '7498141488538872', total_staked_raw: '424525263931797', emission_cap_raw: '500000000000000000', genesis_allocation_raw: '200000000000000000', current_block_reward_xrs: '10.0' } });
  if (p === '/v2/pools') return send({ count: 1, pools: [{ pool_id: 'xrs-xusdc-mainnet-v1', fee_bps: 30, total_value_locked: 204391.09, volume_24h: 17.39855972853635 }], success: true });
  if (p === '/v2/stats') return send({ success: true, data: { block_height: 749412, current_slot: 749412, total_transactions: 7326, total_accounts: 778, total_staked: 424525263931797, validator_count: 3, tps_estimate: 0.033 } });
  if (p === '/v2/blocks') {
    const s = curSlot(); const data = [];
    for (let i = 0; i < 20; i++) data.push({ slot: s - i, poh_timestamp: Date.now() - i * SLOT_MS });
    return send({ success: true, data });
  }
  if (p === '/contract/xrs-xusdc-mainnet-v1') return send({ contract: { contract_type: 'Swap', state: { Swap: { token_a: 'xrs_native', token_b: 'xeris_usdc', reserve_a: 5e14, reserve_b: 8.5e9, fee_bps: 30 } } } });
  const pm = p.match(/^\/contract\/(lp_.+_xrs_pool)$/);
  if (pm) {
    const id = pm[1].slice(3, -9);
    return send({ contract: { contract_type: 'Swap', state: { Swap: { token_a: 'lp_' + id, token_b: 'xrs_native', reserve_a: 4e17 - poolShift * 10, reserve_b: 2e15 + poolShift, fee_bps: 30 } } } });
  }
  const m = p.match(/^\/contract\/([a-z0-9-]+)$/);
  if (m && toks[m[1]]) return send({ contract: { contract_id: m[1], contract_type: 'Launchpad', created_slot: toks[m[1]].created_slot, is_active: true, state: state(toks[m[1]]) } });
  send({ error: 'nf' }, 404);
}).listen(9100, () => console.log('mock node on 9100'));
