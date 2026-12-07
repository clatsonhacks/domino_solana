#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChainForecast, ChainSpec } from "@domino/core";
import { PublicKey } from "@solana/web3.js";
import { loadKeypair } from "@domino/solana";
import { fromUnits, fromWad, MarketsClient, SYMBOL, toUnits } from "./client.js";
import { loadDeployment, setupDeployment } from "./deployment.js";

const HELP = `domino-markets <command>

  setup                                    program config + USDC test token (writes deployments/solana.devnet.json)
  create <chainId> [--b 10] [--fee-bps 100] create a market for a registered chain, opening at the agents' forecast
  list                                     all markets
  status <market>                          prices, state and resolution
  quote <buy|sell> <market> <event> <shares>
  buy <market> <event> <shares>            event = state bitmask, e.g. 3 = events 0 and 1
  sell <market> <event> <shares>
  resolve <market> <nodeId> <yes|no>       resolver only
  faucet <address> [usdc]                  mint USDC test tokens (mint authority only)
  balance [address]
  redeem <market> | refund <market> | claim <market>

Env: MARKETS_KEY (keypair JSON or path; default keys/deployer-keypair.json), SOLANA_RPC_URL, DOMINO_MINT, DOMINO_DATA_DIR`;

const env = process.env;
const dataDir = env.DOMINO_DATA_DIR ?? ".domino";
const key = () => loadKeypair(env.MARKETS_KEY ?? "keys/deployer-keypair.json");

async function chainSpec(chainId: string): Promise<{ spec: ChainSpec; forecast?: ChainForecast; baseline?: ChainForecast }> {
  const chains = JSON.parse(await readFile(join(dataDir, "chains.json"), "utf8")) as { chainId: string; spec: ChainSpec }[];
  const entry = chains.find((c) => c.chainId === chainId);
  if (!entry) throw new Error(`unknown chain ${chainId}`);
  let round: { consensus?: ChainForecast; baseline?: ChainForecast } | undefined;
  try {
    round = JSON.parse(await readFile(join(dataDir, "rounds", `${chainId}.json`), "utf8"));
  } catch {
    // not forecast yet
  }
  return { spec: entry.spec, forecast: round?.consensus, baseline: round?.baseline };
}

const flag = (args: string[], name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1]! : dflt;
};

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === "help") return console.log(HELP);
  if (cmd === "setup") return console.log(await setupDeployment(key(), { rpcUrl: env.SOLANA_RPC_URL }));
  const dep = await loadDeployment();
  const client = new MarketsClient({ rpcUrl: dep.rpcUrl, mint: new PublicKey(dep.mint), signer: key() });
  switch (cmd) {
    case "create": {
      const { spec, forecast, baseline } = await chainSpec(args[0]!);
      const f = forecast ?? baseline;
      if (!f) throw new Error("this chain has no forecast yet");
      const r = await client.create({ spec, forecast: f, b: toUnits(Number(flag(args, "b", "10"))), feeBps: Number(flag(args, "fee-bps", "100")) });
      return console.log(`market ${r.market}\ntx ${r.sig}`);
    }
    case "list":
      for (const m of await client.list()) console.log(m);
      return;
    case "status": {
      const v = await client.view(args[0]!);
      console.log(`${v.address} ${v.status} b=${fromUnits(v.b)} ${SYMBOL} fee=${v.feeBps}bps`);
      v.nodePrices.forEach((p, i) => console.log(`  event ${i}: ${(fromWad(p) * 100).toFixed(1)}%`));
      return;
    }
    case "quote": {
      const [side, market, ev, n] = args;
      const v = await client.view(market!);
      const mask = BigInt(ev!);
      const q = side === "sell" ? await client.quoteSell(market!, mask, toUnits(Number(n))) : await client.quoteBuy(market!, mask, toUnits(Number(n)));
      return console.log(v.address, q);
    }
    case "buy":
    case "sell": {
      const [market, ev, n] = args;
      const r = cmd === "buy" ? await client.buy(market!, BigInt(ev!), toUnits(Number(n))) : await client.sell(market!, BigInt(ev!), toUnits(Number(n)));
      return console.log(r.hash);
    }
    case "resolve": {
      const [market, node, yn] = args;
      return console.log(await client.resolveNode(market!, Number(node), yn === "yes"));
    }
    case "faucet":
      return console.log(await client.mintTo(new PublicKey(args[0]!), toUnits(Number(args[1] ?? "100"))));
    case "balance":
      return console.log(`${fromUnits(await client.balance(args[0] ? new PublicKey(args[0]) : key().publicKey))} ${SYMBOL}`);
    case "redeem":
      return console.log(await client.redeem(args[0]!));
    case "refund":
      return console.log(await client.refund(args[0]!));
    case "claim":
      return console.log(await client.claimCreator(args[0]!));
    default:
      console.log(HELP);
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
