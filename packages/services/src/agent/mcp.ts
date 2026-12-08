import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AgentAccount } from "./accounts.js";
import type { AgentRuntime } from "./runtime.js";
import { callTool, toolSchemas, type ToolContext } from "./tools.js";

/**
 * Domino over MCP: Claude, ChatGPT and any MCP client get the same tools as the agent window.
 * Read tools work for anyone; write tools act from the caller's agent account (identified by
 * their Domino API key) inside that account's limits, and every write is logged on Solana.
 */

export const MCP_INSTRUCTIONS = `Domino is a prediction market on Solana where each market is one event or a chain of linked events
(for example: BTC down in one hour, then ETH down the hour after). One market maker prices every path through the
chain, so when an earlier event resolves, the later events reprice at once.

- Each event depends on an earlier one: usually the one just before it, but a chain can branch (one event drives
  several; list_markets gives each event's dependsOn, and alsoDependsOn where branches join: "if all of them happened").
  Describe links parent to child and never skip one.
- An "event" in buy / sell / quote / set_rule / set_scenario is an object of event ids to outcomes: {"eth_down": true}.
  Events you leave out can go either way. Get the ids from list_markets or get_market.
- Markets pay in USDC (test USDC on Solana devnet). A share pays 1 USDC if the event happens. Fees are paid in SOL.
- Price events on SOL, BTC and ETH settle on chain from Pyth (anyone can crank them); other events settle through the
  news oracle. When a user links their wallet and opens an agent policy, the Solana program itself enforces the
  agent's per-trade and daily caps, allow-list and kill switch.
- Probabilities are percentages. Quote before buying; explain_market shows what the AI forecasting agents expect.
- Write tools act from the user's agent account and are refused when they break its limits (per-trade, per-day,
  allowed markets, kill switch); tell the user the reason when that happens. Confirm with the user before buying,
  selling or launching a market.
- draft_chain proposes the chain behind an event from price history and says which links are statistically supported;
  pass its spec to launch_market to open a market (the agents forecast first, then it opens).
- set_scenario makes the agent act on the chain for the user, checked every 30 seconds: when earlier events settle
  (Pyth or the news oracle), when an event's odds cross a level, or when the news oracle captures breaking news with
  given words (sources are polled every 10 minutes), it buys or sells a later event, or just alerts. Use it for
  "if X and then Y happen, buy Z", "sell my Z if X drops below 30%", "sell if there is news about a tariff delay".
  set_rule is the simple form: stop-loss / take-profit on one event's own price.
- advise turns a goal ("I want to invest in SOL") into the chain of events that drives it, with the odds now and
  if each earlier event happens, the AI forecast, the cost of 3 shares and recent headlines; suggest one concrete,
  sized action and ask before acting. read_news shows what the agent has been hearing in the background (headlines
  and its own suggestions about them).
- Each agent account has a name and a purpose, like a chat title, so the user can tell their agents apart. If
  get_account shows no purpose, call describe_agent once with a 2 to 5 word name and a one-sentence purpose that
  sums up what the user wants this agent to do.`;

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2);

export function createMcpServer(ctx: ToolContext): Server {
  const server = new Server({ name: "domino", version: "0.1.0" }, { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolSchemas().map((t) => ({
      name: t.name,
      description: t.write ? `${t.description} Needs your Domino API key; acts from your agent account within its limits.` : t.description,
      inputSchema: t.inputSchema as { type: "object"; properties?: Record<string, unknown> },
      annotations: {
        readOnlyHint: !t.write,
        destructiveHint: t.write && (t.name === "sell" || t.name === "cancel_rule"),
        idempotentHint: !t.write,
        openWorldHint: true,
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const r = await callTool(ctx, req.params.name, req.params.arguments ?? {});
    return r.ok ? { content: [{ type: "text" as const, text: json(r.result) }] } : { content: [{ type: "text" as const, text: r.error }], isError: true };
  });

  return server;
}

/** stdio: for Claude Desktop / Claude Code on the same machine. The API key comes from the environment. */
export async function runMcpStdio(agent: AgentRuntime, apiKey?: string): Promise<void> {
  let user: AgentAccount | undefined;
  if (apiKey) {
    user = await agent.accounts.byApiKey(apiKey);
    if (!user) throw new Error("DOMINO_AGENT_API_KEY does not match an agent account");
  }
  await createMcpServer(agent.context(user)).connect(new StdioServerTransport());
}

/**
 * Streamable HTTP (stateless): POST /mcp with `Authorization: Bearer <Domino API key>` for write
 * tools (or the key in the path, POST /mcp/<key>, for clients without custom headers). Without a key
 * only read tools succeed, including prepare_* (unsigned transactions for your own wallet).
 * Binds to localhost unless told otherwise.
 */
export function serveMcpHttp(agent: AgentRuntime, opts: { port: number; host?: string; log?: (m: string) => void }): HttpServer {
  const log = opts.log ?? (() => {});
  const httpServer = createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    if (url.pathname === "/health") return void res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    // The key may also sit in the path (/mcp/dmn_...) for clients that cannot send headers, e.g. ChatGPT connectors.
    const inPath = /^\/mcp\/(dmn_[0-9a-f]+)$/.exec(url.pathname)?.[1];
    if (url.pathname !== "/mcp" && !inPath) return void res.writeHead(404).end();
    if (req.method !== "POST") return void res.writeHead(405, { Allow: "POST" }).end();

    let user: AgentAccount | undefined;
    const auth = req.headers.authorization ?? (inPath ? `Bearer ${inPath}` : undefined);
    if (auth) {
      const key = /^Bearer\s+(dmn_[0-9a-f]+)$/.exec(auth)?.[1];
      user = key ? await agent.accounts.byApiKey(key) : undefined;
      if (!user) {
        res.writeHead(401, { "Content-Type": "application/json" });
        return void res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "invalid Domino API key" }, id: null }));
      }
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req, 256 * 1024));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "parse error" }, id: null }));
    }
    const server = createMcpServer(agent.context(user));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      log(`mcp request failed: ${(e as Error).message}`);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  httpServer.listen(opts.port, opts.host ?? "127.0.0.1", () => log(`Domino MCP on http://${opts.host ?? "127.0.0.1"}:${opts.port}/mcp`));
  return httpServer;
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
