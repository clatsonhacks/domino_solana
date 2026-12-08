import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Domino } from "./domino.js";
import { agentSummaries, chainView, type ChainView } from "./readmodel.js";
import type { DataStore } from "./store.js";
import { createWebRoutes } from "./web.js";
import { join as joinPath } from "node:path";
import { MarketImages } from "./images.js";

export interface ApiDeps {
  domino: Domino;
  store: DataStore;
  resolverAccountId: string;
  graderAccountId: string;
  registryTopic?: string;
  network: string;
  /** The Domino agent: accounts, tools, chat. */
  agent?: import("./agent/runtime.js").AgentRuntime;
  /** Accounts the dashboard may create per UTC day (each gets SOL for fees and test USDC from the operator). Default 25. */
  maxAccountsPerDay?: number;
  /** Domino Markets: list, draft and launch. */
  markets?: import("./marketops.js").MarketOps;
  /** Bearer token required for POST /api/markets/launch (the only write). Launch is disabled without it. */
  writeToken?: string;
  /** The multi-source news oracle: sources, settlement records. */
  news?: import("./newsoracle.js").NewsOracle;
  log?: (msg: string) => void;
}

/**
 * Read-only JSON API for the dashboard, plus a server-sent-events stream that pushes a
 * compact chain summary whenever a topic grows. Writes are limited to agent accounts, market
 * drafts and launches; every record lands on the chain's topic on Solana.
 */
export function createApi(deps: ApiDeps) {
  const views = new Map<string, { at: number; view: ChainView }>();

  async function view(chainId: string): Promise<ChainView> {
    const hit = views.get(chainId);
    if (hit && Date.now() - hit.at < 3000) return hit.view;
    const [{ entry, records, ledger }, directory, round] = await Promise.all([
      deps.domino.ledger(chainId),
      deps.domino.directory(),
      deps.store.round(chainId),
    ]);
    const v = chainView({
      entry,
      records,
      ledger,
      directory,
      round,
      resolverAccountId: deps.resolverAccountId,
      graderAccountId: deps.graderAccountId,
    });
    views.set(chainId, { at: Date.now(), view: v });
    return v;
  }

  async function allViews(): Promise<ChainView[]> {
    const chains = await deps.store.chains();
    const out: ChainView[] = [];
    for (const c of chains) {
      try {
        out.push(await view(c.chainId));
      } catch (e) {
        deps.log?.(`view ${c.chainId}: ${(e as Error).message}`);
      }
    }
    return out;
  }

  const listItem = (v: ChainView) => ({
    chainId: v.chainId,
    title: v.title,
    topicId: v.topicId,
    phase: v.phase,
    commitDeadline: v.commitDeadline,
    nodes: v.nodes.map((n) => ({ id: n.id, label: n.label, status: n.status, outcome: n.outcome, window: n.window })),
    agents: v.agents.length,
    revealed: v.agents.filter((a) => a.revealed).length,
    probabilities: v.consensus?.frames.at(-1)?.probabilities,
    lastSeq: v.timeline.at(-1)?.seq ?? 0,
  });

  const images = new MarketImages(joinPath(process.env.DOMINO_DATA_DIR ?? ".domino", "images"), deps.log);
  const web = deps.markets ? createWebRoutes({ markets: deps.markets, store: deps.store, agent: deps.agent, news: deps.news, view, images, log: deps.log }) : undefined;

  const routes: [RegExp, (m: RegExpMatchArray, url: URL) => Promise<unknown>][] = [
    ...(web?.get ?? []),
    [/^\/api\/health$/, async () => ({ ok: true, network: deps.network, registryTopic: deps.registryTopic })],
    [/^\/api\/chains$/, async () => (await allViews()).map(listItem)],
    [/^\/api\/chains\/([a-z0-9_-]+)$/, async (m) => view(m[1]!)],
    [
      /^\/api\/chains\/([a-z0-9_-]+)\/timeline$/,
      async (m, url) => {
        const after = Number(url.searchParams.get("after") ?? 0);
        return (await view(m[1]!)).timeline.filter((t) => t.seq > after);
      },
    ],
    [/^\/api\/agent\/insights$/, async () => (deps.agent ? (await deps.agent.watcher.insights()).slice(0, 12) : [])],
    [/^\/api\/agents$/, async () => agentSummaries(await allViews(), await deps.domino.directory())],
    [
      /^\/api\/agents\/([a-z0-9_-]+)$/,
      async (m) => {
        const all = await allViews();
        const s = agentSummaries(all, await deps.domino.directory()).find((a) => a.agentId === m[1]);
        if (!s) throw Object.assign(new Error("unknown agent"), { status: 404 });
        const chains = all
          .filter((v) => v.agents.some((a) => a.agentId === m[1]))
          .map((v) => ({ ...listItem(v), agent: v.agents.find((a) => a.agentId === m[1]) }));
        return { ...s, chains };
      },
    ],
    [
      /^\/api\/trades$/,
      async () =>
        (await allViews()).flatMap((v) => v.trades.map((t) => ({ ...t, topicId: v.topicId, chainTitle: v.title }))),
    ],
    [/^\/api\/markets$/, async () => (deps.markets ? deps.markets.list() : [])],
    [/^\/api\/oracle\/sources$/, async () => (deps.news ? deps.news.health() : [])],
    [/^\/api\/oracle\/records$/, async () => (deps.news ? deps.news.records() : [])],
    [
      /^\/api\/oracle\/records\/([0-9a-f]{16,64})$/,
      async (m) => {
        const r = deps.news ? await deps.news.record(m[1]!) : null;
        if (!r) throw Object.assign(new Error("no such settlement record"), { status: 404 });
        return r;
      },
    ],
    [
      /^\/api\/markets\/([1-9A-HJ-NP-Za-km-z]{32,44})$/,
      async (m) => {
        if (!deps.agent) throw Object.assign(new Error("markets are not enabled"), { status: 404 });
        const { callTool } = await import("./agent/tools.js");
        const ctx = deps.agent.context();
        const market = await callTool(ctx, "get_market", { market: m[1] });
        if (!market.ok) throw Object.assign(new Error(market.error), { status: 404 });
        const explain = await callTool(ctx, "explain_market", { market: m[1] });
        const r = market.result as { chainId: string };
        const entry = await deps.store.chain(r.chainId);
        return {
          ...(market.result as object),
          explanation: explain.ok ? explain.result : null,
          // The exact rule for each event, so the page can show how it resolves.
          spec: entry ? { topicId: entry.topicId, commitDeadline: entry.spec.commitDeadline, nodes: entry.spec.nodes.map((n) => ({ id: n.id, label: n.label, parent: n.parent, source: n.source, window: n.window })) } : null,
        };
      },
    ],
  ];

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Accept-Encoding");
    // Solana Actions (Blinks) clients read these.
    res.setHeader("Access-Control-Expose-Headers", "X-Action-Version, X-Blockchain-Ids");
    res.setHeader("X-Action-Version", "2.4");
    res.setHeader("X-Blockchain-Ids", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    const url = new URL(req.url ?? "/", "http://localhost");
    // One public port on hosts like Railway: /mcp is passed through to the MCP server in the same container.
    if ((url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) && process.env.MCP_PROXY_PORT) return proxyMcp(req, res, Number(process.env.MCP_PROXY_PORT));
    if (req.method === "POST") return post(req, res, url);
    if (req.method !== "GET") return void res.writeHead(405).end();

    if (url.pathname === "/api/stream") return stream(res);
    const img = /^\/api\/images\/([A-Za-z0-9_-]{3,80})\.jpg$/.exec(url.pathname);
    if (img) {
      const bytes = await images.read(img[1]!);
      if (!bytes) return void res.writeHead(404, { "Cache-Control": "no-store" }).end();
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" });
      return void res.end(bytes);
    }
    if (url.pathname === "/actions.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return void res.end(JSON.stringify({ rules: [{ pathPattern: "/api/actions/**", apiPath: "/api/actions/**" }] }));
    }

    for (const [re, fn] of routes) {
      const m = url.pathname.match(re);
      if (!m) continue;
      try {
        const body = await fn(m, url);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(body, (_k, val) => (typeof val === "bigint" ? val.toString() : val)));
      } catch (e) {
        const status = (e as { status?: number }).status ?? (/unknown chain/.test((e as Error).message) ? 404 : 500);
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: (e as Error).message }));
      }
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not found" }));
  }

  async function proxyMcp(req: IncomingMessage, res: ServerResponse, port: number) {
    const { request } = await import("node:http");
    const up = request({ host: "127.0.0.1", port, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", (e) => {
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `MCP server unavailable: ${e.message}` }));
    });
    req.pipe(up);
  }

  /**
   * One-time state upload for a fresh server: a .tar.gz of the data directory (chains, forecasts,
   * oracle captures). Needs the operator's API token, and is refused once the server has state,
   * so it can never overwrite a running deployment. The process exits afterwards so the host
   * restarts it with the daemon running on the new state.
   */
  async function seed(req: IncomingMessage, send: (s: number, b: unknown) => void) {
    if (!deps.writeToken || req.headers.authorization !== `Bearer ${deps.writeToken}`) return send(401, { error: "seeding needs the operator's API token" });
    const dir = process.env.DOMINO_DATA_DIR ?? ".domino";
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    if (existsSync(join(dir, "chains.json"))) return send(409, { error: "this server already has state; refusing to overwrite it" });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 50 * 1024 * 1024) return send(413, { error: "seed too large" });
      chunks.push(c as Buffer);
    }
    const { spawn } = await import("node:child_process");
    const code = await new Promise<number>((resolve) => {
      const tar = spawn("tar", ["-xzf", "-", "-C", dir], { stdio: ["pipe", "ignore", "inherit"] });
      tar.on("close", (c) => resolve(c ?? 1));
      tar.stdin.end(Buffer.concat(chunks));
    });
    if (code !== 0 || !existsSync(join(dir, "chains.json"))) return send(400, { error: `could not unpack the seed (tar exit ${code})` });
    send(200, { ok: true, bytes: size, note: "restarting with the daemon on this state" });
    setTimeout(() => process.exit(0), 1000);
  }

  async function post(req: IncomingMessage, res: ServerResponse, url: URL) {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body, (_k, val) => (typeof val === "bigint" ? val.toString() : val)));
    };
    if (url.pathname === "/api/admin/seed") return seed(req, send);
    if (!deps.markets && !url.pathname.startsWith("/api/agent/")) return send(404, { error: "markets are not enabled" });
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(await readBody(req, 64 * 1024)) as Record<string, unknown>;
    } catch (e) {
      return send(400, { error: `bad JSON body: ${(e as Error).message}` });
    }
    try {
      // awaited, so an error in an agent route lands in the catch below instead of crashing the process
      if (url.pathname.startsWith("/api/agent/")) return await agentPost(req, url, body, send);
      if (web) {
        const r = await web.post(url.pathname, body, url);
        if (r !== undefined) return send(200, r);
      }
      if (url.pathname === "/api/markets/draft") {
        return send(200, await deps.markets!.draft(body as never));
      }
      if (url.pathname === "/api/markets/launch") {
        if (!deps.writeToken || req.headers.authorization !== `Bearer ${deps.writeToken}`) return send(401, { error: "launch needs the operator's API token" });
        const { spec, b, feeBps } = body as { spec: unknown; b?: number; feeBps?: number };
        return send(200, await deps.markets!.launch(spec, { b, feeBps }));
      }
      return send(404, { error: "not found" });
    } catch (e) {
      return send((e as { status?: number }).status ?? 400, { error: (e as Error).message });
    }
  }

  /**
   * Agent endpoints. The caller's Domino API key (Authorization: Bearer dmn_...) selects their agent
   * account; without one only read tools work.
   *   POST /api/agent/tool    {name, input}         one tool call
   *   POST /api/agent/chat    {messages:[...]}      the agent window (LLM + tools)
   *   POST /api/agent/account {label?, name?, purpose?}  new agent account (capped per day); returns the key once.
   *        Without a purpose, the agent writes one from the first chat (like a chat title).
   */
  let lastListen = 0;
  async function agentPost(req: IncomingMessage, url: URL, body: Record<string, unknown>, send: (s: number, b: unknown) => void) {
    const agent = deps.agent;
    if (!agent) return send(404, { error: "the agent is not enabled" });
    const auth = req.headers.authorization;
    let user;
    if (auth) {
      const key = /^Bearer\s+(dmn_[0-9a-f]+)$/.exec(auth)?.[1];
      user = key ? await agent.accounts.byApiKey(key) : undefined;
      if (!user) return send(401, { error: "invalid Domino API key" });
    }
    if (url.pathname === "/api/agent/tool") {
      const { callTool } = await import("./agent/tools.js");
      // The dashboard calls tools on the user's behalf, so a name or purpose set here is the user's own.
      const r = await callTool({ ...agent.context(user), profileBy: "user" }, String(body.name ?? ""), body.input ?? {});
      return send(r.ok ? 200 : 400, r);
    }
    if (url.pathname === "/api/agent/chat") {
      const { agentChat, profileFromChat } = await import("./agent/chat.js");
      const messages = Array.isArray(body.messages) ? (body.messages as { role: string; content: string }[]) : [];
      const clean = messages.filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string") as { role: "user" | "assistant"; content: string }[];
      if (clean.length === 0) return send(400, { error: "send at least one message" });
      let reply;
      try {
        reply = await agentChat(agent.context(user), clean, { mode: body.mode === "create" ? "create" : undefined });
      } catch (e) {
        console.error(`${new Date().toISOString()} agent chat failed: ${(e as Error).message.slice(0, 400)}`);
        const busy = /429|rate limit|per day/i.test((e as Error).message);
        return send(busy ? 503 : 502, { error: busy ? "The agent's model is over its rate limit right now; try again in a minute." : `The agent could not answer: ${(e as Error).message.slice(0, 160)}` });
      }
      // An agent with no purpose yet gets one from this conversation, like a chat title (in the background).
      if (user && !user.purpose) {
        const id = user.userId;
        void profileFromChat(clean)
          .then(async (p) => {
            const fresh = p && (await agent.accounts.get(id));
            if (!p || !fresh || fresh.purpose) return;
            fresh.name = fresh.name ?? p.name;
            fresh.purpose = p.purpose;
            fresh.profileBy = fresh.profileBy ?? "agent";
            await agent.accounts.save(fresh);
          })
          .catch(() => {});
      }
      return send(200, reply);
    }
    if (url.pathname === "/api/agent/listen") {
      // "check the news now": read the last few hours again (once a minute at most, shared by everyone)
      if (Date.now() - lastListen < 60_000) return send(200, { insights: (await agent.watcher.insights()).slice(0, 12), note: "checked less than a minute ago" });
      lastListen = Date.now();
      const r = await agent.watcher.listen({ hours: 12 });
      return send(200, { read: r.read, relevant: r.relevant, added: r.added.length, insights: (await agent.watcher.insights()).slice(0, 12) });
    }
    if (url.pathname === "/api/agent/account") {
      const max = deps.maxAccountsPerDay ?? 25;
      if ((await agent.accounts.createdOn()) >= max) return send(429, { error: `the demo hands out ${max} agent accounts a day; try again tomorrow` });
      const label = typeof body.label === "string" ? body.label.slice(0, 40) : undefined;
      const { account, apiKey, funding } = await agent.createAccount(label);
      const text = (v: unknown, n: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
      const name = text(body.name, 40);
      const purpose = text(body.purpose, 200);
      if (name || purpose) {
        const fresh = (await agent.accounts.get(account.userId)) ?? account;
        fresh.name = name ?? (purpose && purpose.split(/\s+/).slice(0, 5).join(" "));
        fresh.purpose = purpose;
        fresh.profileBy = "user";
        await agent.accounts.save(fresh);
        Object.assign(account, fresh);
      }
      return send(200, { userId: account.userId, address: account.address, network: account.network, funding, apiKey, limits: account.limits, name: account.name ?? null, purpose: account.purpose ?? null, createdAt: account.createdAt });
    }
    return send(404, { error: "not found" });
  }

  /** SSE: emits `chain` events with the list item whenever a chain's last sequence number changes. */
  function stream(res: ServerResponse) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    const last = new Map<string, number>();
    let closed = false;
    const push = async () => {
      if (closed) return;
      try {
        for (const v of await allViews()) {
          const seq = v.timeline.at(-1)?.seq ?? 0;
          if (last.get(v.chainId) === seq) continue;
          last.set(v.chainId, seq);
          res.write(`event: chain\ndata: ${JSON.stringify(listItem(v))}\n\n`);
        }
        res.write(`: ping ${Date.now()}\n\n`);
      } catch (e) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: (e as Error).message })}\n\n`);
      }
    };
    void push();
    const timer = setInterval(push, 4000);
    res.on("close", () => {
      closed = true;
      clearInterval(timer);
    });
  }

  return createServer((req, res) => void handle(req, res));
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
