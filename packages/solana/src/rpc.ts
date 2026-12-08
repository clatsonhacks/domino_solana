import { Connection, type Commitment } from "@solana/web3.js";

/**
 * One request queue for every Solana connection in the process.
 *
 * Public RPCs cap each IP (devnet: about 100 requests per 10 s, 40 per method, and far fewer for
 * getTransaction). Without a shared queue the API, the market relay and the daemon burst past
 * that together and all of them get 429s. Here every request waits its turn, under an overall
 * pace and a per-method pace, and the calls that move the protocol forward (sending and
 * confirming transactions) go ahead of reads that only feed web pages.
 */
const PUBLIC = (url: string) => /api\.(devnet|testnet|mainnet-beta)\.solana\.com/.test(url);

/** Overall gap between requests: about 9 a second, under both public devnet and free-tier provider caps (10/s). */
const overallMs = Number(process.env.RPC_MIN_INTERVAL_MS ?? 0) || 110;
const URGENT = new Set(["sendTransaction", "getLatestBlockhash", "getSignatureStatuses", "simulateTransaction", "getFeeForMessage", "isBlockhashValid"]);
/** Slowest methods on public endpoints: their own minimum gap. */
const METHOD_MS: Record<string, number> = { getTransaction: 1200, getProgramAccounts: 1000, getSignaturesForAddress: 400, getMultipleAccounts: 300 };

interface Waiter {
  method: string;
  /** Public endpoints also get the per-method gaps; providers like Helius only need the overall pace. */
  strict: boolean;
  urgent: boolean;
  go: () => void;
}
const queue: Waiter[] = [];
const lastAt = new Map<string, number>();
let lastAny = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function gapFor(w: Waiter) {
  if (!w.strict) return 0;
  return Math.max(0, (lastAt.get(w.method) ?? 0) + (METHOD_MS[w.method] ?? 250) - Date.now());
}

function pump() {
  timer = undefined;
  if (!queue.length) return;
  const overall = overallMs;
  const wait = lastAny + overall - Date.now();
  if (wait > 0) return void (timer = setTimeout(pump, wait));
  // urgent first, then the first waiter whose method is free
  let pick = queue.findIndex((w) => w.urgent);
  if (pick < 0) pick = queue.findIndex((w) => gapFor(w) === 0);
  if (pick < 0) {
    const soonest = Math.min(...queue.map((w) => gapFor(w)));
    return void (timer = setTimeout(pump, Math.max(soonest, 20)));
  }
  const [w] = queue.splice(pick, 1);
  lastAny = Date.now();
  lastAt.set(w!.method, lastAny);
  w!.go();
  if (queue.length) timer = setTimeout(pump, overall);
}

function methodsOf(body: unknown): string[] {
  try {
    const j = JSON.parse(String(body));
    return (Array.isArray(j) ? j : [j]).map((x: { method?: string }) => x.method ?? "?");
  } catch {
    return ["?"];
  }
}

/** A fetch that takes its turn in the shared queue. */
export function pacedFetch(url: string): typeof fetch {
  const strict = PUBLIC(url);
  return async (input, init) => {
    const methods = methodsOf(init?.body);
    const method = methods[0]!;
    await new Promise<void>((go) => {
      queue.push({ method, strict, urgent: methods.some((m) => URGENT.has(m)), go });
      if (!timer) pump();
    });
    return fetch(input, init);
  };
}

const shared = new Map<string, Connection>();

/** The process's connection to an RPC: one per URL, every request paced through the shared queue. */
export function connectionFor(rpcUrl: string, commitment: Commitment = "confirmed"): Connection {
  const key = `${rpcUrl}|${commitment}`;
  let c = shared.get(key);
  if (!c) {
    c = new Connection(rpcUrl, { commitment, fetch: pacedFetch(rpcUrl) });
    shared.set(key, c);
  }
  return c;
}
