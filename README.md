# Xeris Gem Screener

Live screener for Xeris launchpad tokens, with a Gem Finder tab. Plain Node (no framework, no build step).

## What it does
- Reads every launchpad token from the Xeris mainnet node (`/v2/contracts`, `/contract/<id>`, pool contracts).
- Prices, market cap, curve progress, age (from slot timestamps), trades.
- Keeps its own history (a point every 5 minutes) to estimate volume and 1h / 6h / 24h change.
- Gem Finder scores tokens: near graduation, new launch, buying activity, fresh graduate.

## Environment variables (all optional)
| Name | Default | Purpose |
|---|---|---|
| `ADMIN_KEY` | none | Turns on the `/admin` page for approving token socials and editing token info (name, ticker, logo, description). Use a long random value. Without it, no one can approve or set links. |
| `XRS_SUPPLY` | 700000000 | Fallback total XRS (whole coins), used only if the node's `/market/supply` cannot be read. |
| `XRS_CIRCULATING` | 200000000 | Fallback circulating XRS (whole coins), same rule. |
| `MONGO_URL` | none | Saves history so it survives redeploys. Without it, history is in memory and resets on restart. |
| `MONGO_DB` | `xerisgems` | Database name. |
| `XERIS_RPC` | `https://mainnetrpc.xerisweb.com` | Node URL. |
| `SITE_NAME` | `Xeris Gem Screener` | Title shown on the site. |
| `BOT_URL` | `https://t.me/XerisTradingBot` | "Open trading bot" button. |
| `POLL_MS` | `45000` | How often the node is read. |

Tune the gem rules in the `GEM` object at the top of `server.js`.

## Run locally
    node server.js           # needs Node 18+
    # offline test with a fake node:
    node dev/mock-node.js &
    XERIS_RPC=http://127.0.0.1:9100 POLL_MS=1000 SNAP_MS=2000 node server.js

## Deploy on Railway
1. Push this folder to a new private GitHub repo.
2. Railway: New Project, Deploy from GitHub repo.
3. (Optional) add `MONGO_URL` with a user that can only read and write the `xerisgems` database.
4. Settings, Networking, Generate Domain.

## Live trades

The node has no trades list, so the screener reads each new block (`/v2/blocks`, `/v2/block/slot/<n>`), picks out contract calls on launchpad curves, token pools and the XRS pool, and confirms each with `/v2/tx/<sig>`. Failed transactions are dropped. Trades are kept in MongoDB for 7 days. On a fresh start it reads back about 6000 slots (set `TRADES_BACKFILL_SLOTS` to change this). `/healthz` shows `trades`, `trade_scan_slot` and `trade_methods` (a count of each contract method seen) for diagnosis.
