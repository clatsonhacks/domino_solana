# Domino

**Trade the chain, not the event.** Domino is a prediction market on Solana for *chains of linked events*:
SOL drops 1% this hour → BTC follows the next hour → ETH follows after that. One market maker prices every
path through the chain, so when an earlier event settles, every later event reprices in the same transaction.

![Domino architecture](docs/architecture.png)

## Live

| | |
|---|---|
| Web app | https://domino-solana.vercel.app |
| API | https://domino-prediction-market-production.up.railway.app/api/markets |
| MCP server | `https://domino-prediction-market-production.up.railway.app/mcp` (streamable HTTP) |
| Market program (devnet) | [`49XEAF6YUSYQaWdLt96SyJwvbHnNMydCda9JnocYZSWC`](https://explorer.solana.com/address/49XEAF6YUSYQaWdLt96SyJwvbHnNMydCda9JnocYZSWC?cluster=devnet) |
| Test USDC mint | [`HxMnBpMpEjLnzcWk8HV4QWhmuUKNkAjGXtqXRVppBW4e`](https://explorer.solana.com/address/HxMnBpMpEjLnzcWk8HV4QWhmuUKNkAjGXtqXRVppBW4e?cluster=devnet) |

### Try it in two minutes

1. Open the web app and connect Phantom or Solflare **on devnet**. You need a little devnet SOL for fees: https://faucet.solana.com.
2. On **Portfolio**, press **Get 1,000 test USDC** (the test-dollar faucet).
3. Open a market, pick an event or a path, and buy. The transaction is built by the API and signed in your wallet.
4. Still on **Portfolio**, create an **agent policy**: fund its escrow and set a per-trade cap, a daily cap and the markets it may trade. Then ask the **Agent** to buy past the cap: the Solana program refuses it. Flip the kill switch and every agent trade is refused.
5. Share a market as a **Blink** from its page, or open the **Oracle** page to see what settles next and the headlines the news oracle is reading.

## Why chains

Real-world events are linked. A Fed hold moves yields, yields move the dollar, the dollar moves gold. Ordinary
prediction markets price each event alone, so the link between them is never traded. Domino prices the joint
distribution of up to 6 events (64 paths) with one LMSR, which lets you buy:

- **one event**: "BTC ↓ 0.5%", whatever happens before it;
- **a path**: "BTC ↓ only if SOL ↓ happens first", cheaper, and pays only on that path;
- **any set of paths**, with one quote and one transaction.

## Architecture

The diagram above in three layers ([SVG source](docs/architecture.svg)):

- **People and agents.** A trader signs every trade in Phantom or Solflare. Claude, Cursor or any MCP client
  quotes, advises and trades as an agent with its own API key. A market can be shared as a Blink. Pyth
  settlement, cancelling after a timeout and claiming earnings are open to anyone.
- **Off chain.** The Next.js web app (Vercel) talks to one backend container (Railway) that serves the API and
  the MCP server and runs the daemon. The API prices quotes from the joint path odds and builds unsigned v0
  transactions for the wallet; agent trades are sent from the agent's own key. Every 30 seconds the daemon
  queues new chains, has the AI forecasters seal and reveal their forecasts, opens markets at the pooled
  forecast, posts Pyth updates to settle price events, runs the news oracle for news events and runs each
  agent's scenarios. Specs, sealed forecasts, reveals, grades and oracle records are posted to append-only
  memo topics on Solana, so anyone can replay them.
- **On chain.** One Anchor program, `domino-market`, with integer LMSR math from `crates/domino-math`. A
  `Market` PDA holds the USDC vault and prices up to 64 paths; `Position` PDAs hold each trader's shares;
  an `AgentPolicy` PDA caps what an agent key may spend; a `Book` PDA splits fees between owners, backers and
  the protocol. Settling an event reprices every later event in the same transaction.

How a trade flows: the web app asks the API for a quote and an unsigned transaction → the wallet signs and sends
it → `buy` moves USDC into the market vault and shares into the trader's `Position` → when the event's window
closes, anyone posts the Pyth price and calls `resolve_node_pyth` → winners call `redeem` for 1 USDC a share.

## What runs on Solana

| Piece | What it does |
|---|---|
| `programs/domino-market` | Anchor program. A market per chain with a USDC vault owned by the market PDA. `create_market` locks the worst-case subsidy `b·ln(1/p_min)`, so the maker can never owe more than it put in. `buy` / `sell` take any path set with slippage bounds. |
| Pyth settlement | `resolve_node_pyth` is **permissionless**: anyone posts a fully verified Pyth `PriceUpdateV2`; the program checks the feed id, the publish-time window and the confidence, then settles the event and drops the paths it contradicts. |
| News settlement | `resolve_node_attested` settles news events with the hash of a replayable oracle record. If no one resolves, anyone can cancel after a liveness timeout and traders get refunds. |
| Agent limits | An `AgentPolicy` PDA holds an escrow and lets an agent key trade only within per-trade and daily caps (by the Solana clock), on allowed markets, with an owner kill switch. The limits are enforced by the program, not by our server. |
| Earnings book | Every market has a `Book` PDA naming its owners. Trading fees split **40% owners** (the chain's proposer 60% of that, the first creator of each reused event the rest), **40% liquidity** and **20% protocol**. The house deposit and anyone who `back`s the market before its first window share the maker's result plus the liquidity fees pro rata to stake; backing an untraded market also raises `b`. `claim_book` pays each share once, permissionlessly, only to its owner. |
| `crates/domino-math` | Q60 fixed-point LMSR in integer math: log-sum-exp over live paths, buys round up, sells round down. |

## Who earns

| Role | How they earn |
|---|---|
| Traders | Shares on the path that happens pay 1 USDC each; sell any time before a window ends. |
| Chain owner | Whoever proposes a chain on Create (with a wallet connected) owns it: 60% of the owners' 40% of every fee. |
| Event owners | The first wallet to list a market with an event (same rule, same window) gets a cut of the owners' share of every later chain that reuses it. |
| Backers (liquidity) | Stake USDC behind the market maker before the first window opens. Backers and the house share the maker's result after paying winners, plus 40% of fees, pro rata. They can lose part of the stake if traders win. |
| Protocol | 20% of fees, paid to the config's fee recipient. |
| AI forecasters | Graded link by link against a statistical baseline; skill above the baseline earns them rewards. |

Claims are on the portfolio page once a market settles (or is cancelled: the pool then goes back to the stakes).

## AI forecasters and the oracle

- `packages/agents`: forecasting agents estimate the first event and each link (P(next | previous happened) and
  P(next | it didn't)). Markets open at their pooled forecast; each link is graded against a statistical baseline.
- `packages/oracle`: the news oracle settles an event only from two independent publishers or the official
  source alone, keeps the exact quote that decided it, checks negation, numbers and the event window, and
  produces a record anyone can replay to the same hash.
- `packages/core`: chain specs, joint path probabilities, scoring.

## Web app

`apps/web` (Next.js 16): markets, a market page with the chain, every path, sealed forecasts and a trade ticket
(Phantom / Solflare via Wallet Standard), portfolio with the agent limits, an agent chat, and the oracle. Each
market can be shared as a Solana Action (Blink). When the API is offline the app shows labelled demo data.

- **Create**: describe a market in words ("Fed holds → gold rallies"); the API drafts the chain, picks Pyth or the
  news oracle for each event and the time windows, and refuses a market whose events and windows are already listed.
  The agents forecast it, and it opens on chain at their pooled forecast.
- **Agent chat**: ask for advice on a goal ("I want exposure to SOL") and it finds the chain that drives it, with the
  odds now and if each earlier event happens, the AI forecast and the cost of a position; or tell it "if X then Y
  happens, buy Z" and it watches every 30 seconds. It trades from its own key inside the on-chain `AgentPolicy`.
- **Agents for a task**: on the Agent page, create an agent with a name and a task ("buy SOL follows after a BTC
  rally, at most 5 USDC a trade"). It gets its own Solana key, test USDC and an API key (shown once; the server keeps
  only a hash) with a ready MCP config. Each agent's card shows its balance, caps, today's spend and the rules it
  is watching; pick which one the chat speaks as.
- **Pictures**: each market gets its own picture from an image model (Pollinations), drawn from its events.

## Use it from Claude, Cursor or any MCP client

```json
{
  "mcpServers": {
    "domino": {
      "url": "https://domino-prediction-market-production.up.railway.app/mcp",
      "headers": { "Authorization": "Bearer dmn_..." }
    }
  }
}
```

Without the header the read tools work (markets, quotes, advice, news). With an agent's API key from the Agent
page, the write tools act as that agent, inside its limits. Clients that cannot send headers can use
`/mcp/<api key>` as the URL.

Tools: `list_markets`, `get_market`, `explain_market`, `quote`, `advise`, `draft_chain`, `launch_market`,
`prepare_buy` / `prepare_sell` / `prepare_redeem` (unsigned transactions for your wallet), `buy` / `sell` (from the
agent key, inside its on-chain limits), `set_scenario`, `set_rule`, `read_news`.

## Backend

One container (`Dockerfile`, `deploy/start.sh`) runs the API, the MCP server (served under `/mcp`) and the daemon:
every 30 seconds it keeps the next hourly BTC → SOL chain queued, has the agents forecast new chains (sealed
commits, then reveals), opens markets at their consensus, posts Pyth updates to settle price events, runs the news
oracle and relays market state. It is deployed on Railway with a volume at `/data` (`DOMINO_DATA_DIR=/data`).

All Solana calls in the process share one paced queue (about 9 requests a second; sending and confirming
transactions go first), so it runs on the public devnet RPC or a free provider plan. Set `SOLANA_RPC_URL` to a
provider such as Helius for headroom.

The forecasters, the news oracle and the agent chat call models on Groq. On the free plan each model has a small
per-minute and daily token budget, so the chat moves to the next model (`CHAT_FALLBACK_MODEL`) when one is spent;
set `CHAT_GROQ_API_KEY` to give the chat a key of its own.

## Run it

```bash
pnpm install
cp .env.example .env          # fill in keys (see the comments in it)
echo NEXT_PUBLIC_DOMINO_API=https://domino-prediction-market-production.up.railway.app > apps/web/.env.local
pnpm --dir apps/web dev       # http://localhost:3000
pnpm test                     # TypeScript packages
cargo test -p domino-math -p domino-market
```

Building and deploying the program needs the Solana CLI and Anchor 1.2.2:

```bash
anchor build
anchor deploy --provider.cluster devnet
```

## Status

Devnet only, test USDC only. No real money.
