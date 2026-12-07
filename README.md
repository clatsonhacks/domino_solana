# Domino

**Trade the chain, not the event.** Domino is a prediction market on Solana for *chains of linked events*:
SOL drops 1% this hour → BTC follows the next hour → ETH follows after that. One market maker prices every
path through the chain, so when an earlier event settles, every later event reprices in the same transaction.

## Why chains

Real-world events are linked. A Fed hold moves yields, yields move the dollar, the dollar moves gold. Ordinary
prediction markets price each event alone, so the link between them is never traded. Domino prices the joint
distribution of up to 6 events (64 paths) with one LMSR, which lets you buy:

- **one event**: "BTC ↓ 0.5%", whatever happens before it;
- **a path**: "BTC ↓ only if SOL ↓ happens first", cheaper, and pays only on that path;
- **any set of paths**, with one quote and one transaction.

## What runs on Solana

| Piece | What it does |
|---|---|
| `programs/domino-market` | Anchor program. A market per chain with a USDC vault owned by the market PDA. `create_market` locks the worst-case subsidy `b·ln(1/p_min)`, so the maker can never owe more than it put in. `buy` / `sell` take any path set with slippage bounds. |
| Pyth settlement | `resolve_node_pyth` is **permissionless**: anyone posts a fully verified Pyth `PriceUpdateV2`; the program checks the feed id, the publish-time window and the confidence, then settles the event and drops the paths it contradicts. |
| News settlement | `resolve_node_attested` settles news events with the hash of a replayable oracle record. If no one resolves, anyone can cancel after a liveness timeout and traders get refunds. |
| Agent limits | An `AgentPolicy` PDA holds an escrow and lets an agent key trade only within per-trade and daily caps (by the Solana clock), on allowed markets, with an owner kill switch. The limits are enforced by the program, not by our server. |
| `crates/domino-math` | Q60 fixed-point LMSR in integer math: log-sum-exp over live paths, buys round up, sells round down. |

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

## Run it

```bash
pnpm install
cp .env.example .env          # fill in keys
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
