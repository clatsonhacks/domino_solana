import { ClaudeForecastModel, GroqForecastModel, type ForecastModel } from "@domino/agents";
import { BlsClient, HybridPriceSource, KalshiClient, PythClient, PythMcpClient, type PriceSource } from "@domino/oracle";
import { loadConfig, type Config } from "./config.js";
import { Domino, type PayoutRelay } from "./domino.js";
import { SolanaReader, SolanaWriter } from "./io.js";
import { join } from "node:path";
import { createMarketOps, type MarketOps } from "./marketops.js";
import { createAgentRuntime, type AgentRuntime } from "./agent/runtime.js";
import { createNewsOracle, type NewsOracle } from "./newsoracle.js";
import { DataStore } from "./store.js";

export interface Runtime {
  config: Config;
  store: DataStore;
  domino: Domino;
  writer: SolanaWriter;
  pyth: PriceSource;
  /** The multi-source news oracle (feeds, captures, readers, settlement records). */
  news: NewsOracle;
  /** Present when the market program is set up: opens markets, settles them and builds wallet transactions. */
  markets?: MarketOps;
  /** The Domino agent: accounts with limits, tools, rules. Present when markets are. */
  agent?: AgentRuntime;
}

/**
 * Wire the real dependencies from the environment. The forecast model is enabled when
 * Anthropic credentials are available (API key, auth token, or an `ant auth login` profile);
 * pass `model: null` to force baseline-only operation.
 */
export async function createRuntime(opts: { model?: ForecastModel | null; relay?: PayoutRelay; log?: (m: string) => void } = {}): Promise<Runtime> {
  const config = await loadConfig();
  const store = new DataStore(config.env.DOMINO_DATA_DIR);
  const reader = new SolanaReader(config.env.SOLANA_RPC_URL, 4000, join(config.env.DOMINO_DATA_DIR, "topic-cache"));
  const writer = new SolanaWriter(config.env.SOLANA_RPC_URL, join(config.env.DOMINO_DATA_DIR, "topic-keys.json"), reader);
  const e = config.env;
  // The free Pyth plan has no Hermes key but does give MCP access; prefer MCP when its token is set.
  const mcpSymbols = e.PYTH_MCP_SYMBOLS ? JSON.parse(e.PYTH_MCP_SYMBOLS) : undefined;
  const pyth: PriceSource = e.PYTH_PRO_ACCESS_TOKEN
    ? new PythMcpClient({ accessToken: e.PYTH_PRO_ACCESS_TOKEN, url: e.PYTH_MCP_URL, symbols: mcpSymbols })
    : e.PYTH_API_KEY
      ? // Hermes resolves (signed, real-time); MCP candles give history in one call per feed.
        new HybridPriceSource(
          new PythClient({ baseUrl: e.PYTH_HERMES_URL, apiKey: e.PYTH_API_KEY }),
          new PythMcpClient({ accessToken: e.PYTH_API_KEY, url: e.PYTH_MCP_URL, symbols: mcpSymbols, perMinute: 30, perHour: 600 }),
        )
      : new PythClient({ baseUrl: e.PYTH_HERMES_URL });
  const priceDelaySec = e.PYTH_DELAY_SEC ?? (e.PYTH_PRO_ACCESS_TOKEN ? 960 : 0);
  const kalshi = new KalshiClient({ baseUrl: config.env.KALSHI_API_URL });
  const bls = new BlsClient({ apiKey: config.env.BLS_API_KEY });
  const relay = opts.relay;
  const llm = e.DOMINO_LLM ?? (e.GROQ_API_KEY ? "groq" : "claude");
  let markets: Runtime["markets"];
  const log = opts.log ?? ((m: string) => console.log(`${new Date().toISOString()} ${m}`));
  const model =
    opts.model === null
      ? undefined
      : (opts.model ?? (llm === "groq" ? new GroqForecastModel({ apiKey: e.GROQ_API_KEY, model: e.GROQ_MODEL }) : new ClaudeForecastModel()));
  const news = createNewsOracle(config.env.DOMINO_DATA_DIR, e.GROQ_API_KEY);
  const domino = new Domino({
    config,
    store,
    topics: {
      createTopic: (memo) => writer.createTopic(memo),
      submit: async (as, topicId, msg) => {
        const r = await writer.submit(as, topicId, msg);
        reader.invalidate(topicId);
        return r;
      },
    },
    reader,
    pyth,
    priceDelaySec,
    news,
    kalshi,
    bls,
    model,
    relay,
    log: opts.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`)),
  });
  let agent: AgentRuntime | undefined;
  try {
    markets = await createMarketOps({ store, domino, pyth, operator: config.operator, rpcUrl: config.env.SOLANA_RPC_URL, log });
    if (markets) agent = await createAgentRuntime({ ops: markets, store, domino, dataDir: config.env.DOMINO_DATA_DIR, news: news.store, log });
  } catch (e) {
    log(`markets disabled: ${(e as Error).message}`);
  }
  return { config, store, domino, writer, pyth, news, markets, agent };
}
