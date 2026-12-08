#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { ENTITLED_FEEDS, hourlyCryptoChain, parseChainSpec, PYTH_FEEDS } from "@domino/core";
import { createApi } from "./api.js";
import { createRuntime } from "./runtime.js";
import { explorerUrl } from "./marketops.js";
import { setupSolana } from "./setup.js";

const HELP = `domino <command>

  registry:create            create the agent registry topic (put it in DOMINO_REGISTRY_TOPIC)
  agents:register            self-register every agent in DOMINO_AGENT_KEYS on the registry topic
  chain:register <spec.json> create a topic for a chain spec and post the register message
  chain:hourly [hoursAhead]  register the hourly BTC -> ETH chain starting N hours ahead (default 2)
  chain:forecast <chainId>   run the agents' round and commit every forecast now
  chain:reveal <chainId>     reveal sealed forecasts (after the deadline)
  chain:resolve <chainId>    post resolutions that are due
  chain:grade <chainId>      grade a final chain
  chain:status <chainId>     print the chain's ledger summary
  chains                     list registered chains
  daemon [intervalSec]       run every step on a schedule (default 30s) and keep an hourly chain queued
  api [port]                 serve the dashboard API (default API_PORT or 8787)
  market:draft <SYMBOL> <up|down> <pct> <startISO> [minutes]
                             propose the chain behind a target event (e.g. Crypto.ETH/USD down 1 2026-12-09T21:00:00Z 60)
  market:launch <draft.json|spec.json> [b]
                             register the chain and request a market; the daemon opens it after the agents forecast
  markets                    list markets
  agent:create [label]       new agent account (limits, SOL for fees and test USDC); prints its API key once
  agent:tools                list the agent's tools and their input schemas
  agent:tool <name> [json]   run a tool (DOMINO_AGENT_API_KEY selects the account)
  mcp                        MCP server on stdio (Claude Desktop / Claude Code); DOMINO_AGENT_API_KEY = your key
  mcp:http [port] [host]     MCP server over Streamable HTTP at /mcp (default 127.0.0.1:8790); Bearer API key
  setup                      create and fund devnet keys for the agents, resolver and grader (.env, .domino/)
`;

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help") return void console.log(HELP);
  if (cmd === "setup") return void (await setupSolana());
  const needsModel = cmd === "chain:forecast" || cmd === "daemon";
  const quiet = cmd === "mcp"; // stdio MCP: stdout carries the protocol, so log to stderr
  const rt = await createRuntime({ model: needsModel ? undefined : null, log: quiet ? (m) => console.error(m) : undefined });
  const { domino, config, store } = rt;
  try {
    switch (cmd) {
      case "registry:create": {
        const t = await domino.createRegistry();
        console.log(`registry topic: ${t}\nadd DOMINO_REGISTRY_TOPIC=${t} to .env`);
        break;
      }
      case "agents:register":
        console.log(await domino.registerAgents());
        break;
      case "chain:register": {
        if (!args[0]) throw new Error("usage: chain:register <spec.json>");
        const spec = parseChainSpec(JSON.parse(await readFile(args[0], "utf8")));
        assertEntitled(spec);
        const e = await domino.registerChain(spec);
        console.log(`${e.chainId} -> topic ${e.topicId} (seq ${e.registerSeq})`);
        console.log(explorerUrl("address", e.topicId));
        break;
      }
      case "chain:hourly": {
        const hours = Number(args[0] ?? 2);
        const start = Math.ceil(Date.now() / 3_600_000) * 3_600_000 + (hours - 1) * 3_600_000;
        const e = await domino.registerChain(hourlyCryptoChain(start, { follower: config.env.HOURLY_FOLLOWER ?? "ETH" }));
        console.log(`${e.chainId} -> topic ${e.topicId}`);
        break;
      }
      case "chain:forecast": {
        const r = await domino.forecast(need(args[0]));
        for (const a of r.agents) console.log(`${a.agentId}: ${a.abstained ? `abstained (${a.abstained})` : `root p=${a.forecast?.root.p.toFixed(3)}`}`);
        break;
      }
      case "chain:reveal":
        console.log(await domino.reveal(need(args[0])));
        break;
      case "chain:resolve":
        console.log(`${await domino.resolve(need(args[0]))} resolution(s) posted`);
        break;
      case "chain:grade":
        console.log(await domino.grade(need(args[0])));
        break;
      case "chain:status": {
        const { entry, ledger } = await domino.ledger(need(args[0]));
        console.log(JSON.stringify({ topic: entry.topicId, agents: ledger.agents.map((a) => ({ id: a.agentId, revealed: !!a.forecast })), outcomes: ledger.outcomes, unresolved: ledger.unresolved, rejected: ledger.rejected }, null, 2));
        break;
      }
      case "market:draft": {
        if (!rt.markets) throw new Error("markets are not deployed");
        const [symbol, direction, pct, start, minutes] = args;
        if (!symbol || !direction || !pct || !start) throw new Error("usage: market:draft <SYMBOL> <up|down> <pct> <startISO> [minutes]");
        const d = await rt.markets.draft({ symbol: symbol as never, direction: direction as "up" | "down", thresholdPct: Number(pct), start, minutes: Number(minutes ?? 60) });
        const file = `${config.env.DOMINO_DATA_DIR}/drafts/${d.spec.id}.json`;
        await (await import("node:fs/promises")).mkdir(`${config.env.DOMINO_DATA_DIR}/drafts`, { recursive: true });
        await (await import("node:fs/promises")).writeFile(file, JSON.stringify(d, null, 2));
        console.log(`chain: ${d.spec.title}  (${d.historyHours}h of history)`);
        for (const l of d.links)
          console.log(`  ${l.fromLabel} -> ${l.toLabel}: ${(l.pGivenParent * 100).toFixed(0)}% after the driver (n=${l.nParent}) vs ${(l.pGivenNotParent * 100).toFixed(0)}% otherwise (n=${l.nNotParent}), z=${l.z.toFixed(1)} ${l.supported ? "SUPPORTED" : "weak"}`);
        for (const n of d.notes) console.log(`  note: ${n}`);
        console.log(`saved ${file}`);
        break;
      }
      case "market:launch": {
        if (!rt.markets) throw new Error("markets are not deployed");
        if (!args[0]) throw new Error("usage: market:launch <draft.json|spec.json> [b] [network]");
        const raw = JSON.parse(await readFile(args[0], "utf8")) as { spec?: unknown };
        const spec = parseChainSpec(raw.spec ?? raw);
        assertEntitled(spec);
        const e = await rt.markets.launch(spec, { b: args[1] ? Number(args[1]) : undefined });
        console.log(`${e.chainId} registered on topic ${e.topicId}; market requested on ${(e as { market?: { network: string } }).market?.network}. The daemon opens it once the agents have forecast (${config.env.FORECAST_LEAD_MIN} min before ${e.spec.commitDeadline}).`);
        break;
      }
      case "agent:create": {
        if (!rt.agent) throw new Error("markets are not deployed");
        const { account, apiKey, funding } = await rt.agent.createAccount(args[0]);
        console.log(`agent account ${account.userId}
address ${account.address} (Solana devnet)
funding ${funding}
API key (shown once, keep it secret): ${apiKey}`);
        break;
      }
      case "agent:tools": {
        const { toolSchemas } = await import("./agent/tools.js");
        for (const t of toolSchemas()) console.log(`${t.write ? "write" : "read "}  ${t.name.padEnd(16)} ${t.description.slice(0, 110)}`);
        break;
      }
      case "agent:tool": {
        if (!rt.agent) throw new Error("markets are not deployed");
        const { callTool } = await import("./agent/tools.js");
        const key = process.env.DOMINO_AGENT_API_KEY;
        const user = key ? await rt.agent.accounts.byApiKey(key) : undefined;
        if (key && !user) throw new Error("DOMINO_AGENT_API_KEY does not match an agent account");
        const r = await callTool(rt.agent.context(user), args[0] ?? "", args[1] ? JSON.parse(args[1]) : {});
        console.log(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
        break;
      }
      case "mcp": {
        if (!rt.agent) throw new Error("markets are not deployed");
        const { runMcpStdio } = await import("./agent/mcp.js");
        await runMcpStdio(rt.agent, process.env.DOMINO_AGENT_API_KEY);
        return; // keep serving
      }
      case "mcp:http": {
        if (!rt.agent) throw new Error("markets are not deployed");
        const { serveMcpHttp } = await import("./agent/mcp.js");
        serveMcpHttp(rt.agent, { port: Number(args[0] ?? 8790), host: args[1], log: (m) => console.log(m) });
        return; // keep serving
      }
      case "markets":
        if (!rt.markets) throw new Error("markets are not deployed");
        for (const m of await rt.markets.list())
          console.log(`${m.network.padEnd(15)} ${m.address}  ${m.chain?.chainId ?? "-"}  ${m.view.status}  ${m.view.nodePrices.map((p) => `${(Number(p) / 1e16).toFixed(1)}%`).join(" / ")}`);
        break;
      case "chains":
        for (const c of await store.chains()) console.log(`${c.chainId}\t${c.topicId}\tdeadline ${c.spec.commitDeadline}`);
        break;
      case "daemon": {
        const interval = Number(args[0] ?? 30) * 1000;
        console.log(`daemon running every ${interval / 1000}s`);
        let lastNewsPoll = 0;
        for (;;) {
          // the news oracle watches its sources continuously: a NO by absence needs an unbroken poll log
          if (Date.now() - lastNewsPoll >= 10 * 60_000) {
            lastNewsPoll = Date.now();
            try {
              const r = await rt.news.poll();
              console.log(`${new Date().toISOString()} news oracle: ${r.polled} sources polled, ${r.added} new captures${r.failed.length ? `, failed: ${r.failed.join(", ")}` : ""}`);
              // the agent listens: new headlines that touch a market become suggestions for the user
              if (r.added > 0 && rt.agent) {
                const heard = await rt.agent.watcher.listen().catch((e: Error) => (console.error(`agent listening: ${e.message}`), undefined));
                if (heard?.added.length) console.log(`${new Date().toISOString()} agent heard ${heard.relevant} relevant headline(s), wrote ${heard.added.length} suggestion(s)`);
              }
            } catch (e) {
              console.error(`news poll: ${(e as Error).message}`);
            }
          }
          if (config.env.DOMINO_HOURLY !== "off") await ensureHourly();
          await domino.tick();
          if (rt.markets) {
            try {
              await rt.markets.createPending();
              await rt.markets.relay();
              await rt.agent?.runRules();
            } catch (e) {
              console.error(`markets relay: ${(e as Error).message}`);
            }
          }
          await new Promise((r) => setTimeout(r, interval));
        }
      }
      case "oracle:poll": {
        console.log(await rt.news.poll());
        break;
      }
      case "oracle:health": {
        for (const h of await rt.news.health()) console.log(`${h.sourceId.padEnd(11)} tier ${h.tier}  ${String(h.captures).padStart(4)} captures  last ${h.lastPollAt ?? "never"} ${h.lastOk === false ? "FAILED" : ""}`);
        break;
      }
      case "oracle:settle": {
        // A dry run of the news oracle on a question file (no market, nothing posted on chain).
        const q = JSON.parse(await readFile(args[0]!, "utf8"));
        const { settle } = await import("@domino/oracle");
        const rec = await settle({ question: q, register: rt.news.register, captures: await rt.news.store.captures(), polls: await rt.news.store.polls(), readers: rt.news.readers });
        await rt.news.saveRecord(args[1] ?? "check", args[2] ?? "question", rec);
        console.log(JSON.stringify({ recordHash: rec.recordHash, captures: rec.captures.map((c) => `${c.sourceId}: ${c.title}`), readings: rec.readings.map((r) => ({ reader: r.readerId, model: r.model, accepted: r.validation.accepted.length, leads: r.validation.leads.length, rejected: r.validation.rejected.map((x) => x.reason), rule: r.rule.kind, error: r.error })), result: rec.result }, null, 2));
        break;
      }
      case "api": {
        const port = Number(args[0] ?? config.env.API_PORT);
        createApi({
          domino,
          store,
          resolverAccountId: config.resolver.accountId,
          graderAccountId: config.grader.accountId,
          registryTopic: config.env.DOMINO_REGISTRY_TOPIC,
          network: "solana-devnet",
          markets: rt.markets,
          agent: rt.agent,
          news: rt.news,
          writeToken: process.env.DOMINO_API_TOKEN,
        }).listen(port, () => console.log(`Domino API on http://localhost:${port}/api/chains`));
        return; // keep serving
      }
      default:
        throw new Error(`unknown command ${cmd}\n\n${HELP}`);
    }
  } finally {
    if (cmd !== "api" && cmd !== "daemon" && cmd !== "mcp" && cmd !== "mcp:http") rt.writer.close();
  }

  /** Keep the next two hourly chains registered so there is always one open for forecasts. */
  async function ensureHourly() {
    for (const h of [2, 3]) {
      const start = Math.ceil(Date.now() / 3_600_000) * 3_600_000 + (h - 1) * 3_600_000;
      const spec = hourlyCryptoChain(start, { follower: config.env.HOURLY_FOLLOWER ?? "ETH" });
      const have = (await store.chain(spec.id)) as { market?: unknown } | undefined;
      if (have && (have.market || !rt.markets)) continue;
      try {
        // each hourly chain also gets a market, opened once the agents have forecast it
        if (rt.markets) await rt.markets.launch(spec, { b: Number(process.env.HOURLY_LIQUIDITY ?? 50) });
        else await domino.registerChain(spec);
      } catch (e) {
        console.error(`hourly ${spec.id}: ${(e as Error).message}`);
      }
    }
  }
}

/**
 * Refuse a chain that uses a Pyth feed this project's key cannot read: it would be registered
 * on the topic log (where it can never be edited) and then fail to forecast or resolve.
 * Set PYTH_ALLOW_UNENTITLED=1 for a key with a wider plan.
 */
function assertEntitled(spec: ReturnType<typeof parseChainSpec>): void {
  if (process.env.PYTH_ALLOW_UNENTITLED === "1") return;
  const ok = new Set(ENTITLED_FEEDS.map((s) => PYTH_FEEDS[s].toLowerCase()));
  const bad = spec.nodes.filter((n) => n.source.kind === "pyth_move" && !ok.has(n.source.feedId.toLowerCase()));
  if (bad.length > 0) {
    throw new Error(
      `chain ${spec.id} uses Pyth feeds this key cannot read: ${bad.map((n) => (n.source.kind === "pyth_move" ? n.source.symbol : n.id)).join(", ")}. ` +
        `Readable: ${ENTITLED_FEEDS.join(", ")}. (PYTH_ALLOW_UNENTITLED=1 to override)`,
    );
  }
}

function need(x: string | undefined): string {
  if (!x) throw new Error("missing chain id");
  return x;
}

main().catch((e) => {
  console.error(e instanceof Error && process.env.DOMINO_DEBUG ? e.stack : e instanceof Error ? e.message : e);
  process.exit(1);
});
