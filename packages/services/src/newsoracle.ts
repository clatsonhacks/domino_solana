import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OracleStore, Register, defaultReaders, pollSources, replaySettlement, type SettlementRecord } from "@domino/oracle";
import type { NewsOracleDeps } from "./resolution.js";

/**
 * The news oracle as the operator runs it: the source register, the capture store, two
 * independent readers, and a folder of settlement records (every attempt is kept, decided or not).
 */
export interface NewsOracle extends NewsOracleDeps {
  /** Poll every registered feed once. */
  poll(): Promise<{ added: number; polled: number; failed: string[] }>;
  records(): Promise<RecordSummary[]>;
  record(hash: string): Promise<(SettlementRecord & { chainId: string; nodeId: string; replay: { ok: boolean; hashOk: boolean } }) | null>;
  health(): Promise<SourceHealth[]>;
}

export interface RecordSummary {
  chainId: string;
  nodeId: string;
  recordHash: string;
  at: string;
  question: string;
  result: SettlementRecord["result"];
  captures: number;
  readers: number;
}

export interface SourceHealth {
  sourceId: string;
  name: string;
  tier: number;
  ownerGroup: string;
  lastPollAt: string | null;
  lastOk: boolean | null;
  captures: number;
  pollsToday: number;
}

export function createNewsOracle(dataDir: string, apiKey?: string): NewsOracle {
  const register = new Register();
  const store = new OracleStore(join(dataDir, "oracle", "store.json"));
  const dir = join(dataDir, "oracle", "records");
  const readers = apiKey || process.env.GROQ_API_KEY ? defaultReaders(apiKey) : [];
  const load = async (f: string) => JSON.parse(await readFile(join(dir, f), "utf8")) as SettlementRecord & { chainId: string; nodeId: string };
  return {
    register,
    store,
    readers,
    async saveRecord(chainId, nodeId, rec) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${rec.at.replace(/[:.]/g, "-")}__${rec.recordHash.slice(0, 16)}.json`), JSON.stringify({ chainId, nodeId, ...rec }, null, 1));
    },
    poll: () => pollSources(register, store),
    async records() {
      let files: string[] = [];
      try {
        files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort().reverse();
      } catch {
        return [];
      }
      const out: RecordSummary[] = [];
      for (const f of files.slice(0, 200)) {
        const r = await load(f);
        out.push({ chainId: r.chainId, nodeId: r.nodeId, recordHash: r.recordHash, at: r.at, question: r.question.question, result: r.result, captures: r.captures.length, readers: r.readings.length });
      }
      return out;
    },
    async record(hash) {
      let files: string[] = [];
      try {
        files = await readdir(dir);
      } catch {
        return null;
      }
      const f = files.find((x) => x.includes(hash.slice(0, 16)));
      if (!f) return null;
      const r = await load(f);
      const texts = new Map((await store.captures()).map((c) => [c.id, c]));
      // the file carries chainId/nodeId beside the record; the hash covers the record alone
      const { chainId: _c, nodeId: _n, ...rec } = r;
      const replay = replaySettlement(rec, texts, register);
      return { ...r, replay: { ok: replay.ok, hashOk: replay.hashOk } };
    },
    async health() {
      const [caps, polls] = await Promise.all([store.captures(), store.polls()]);
      const dayAgo = Date.now() - 24 * 3600_000;
      return register.entries.map((e) => {
        const mine = polls.filter((p) => p.sourceId === e.sourceId);
        const last = mine[mine.length - 1];
        return {
          sourceId: e.sourceId,
          name: e.name,
          tier: e.tier,
          ownerGroup: e.ownerGroup,
          lastPollAt: last?.at ?? null,
          lastOk: last ? last.ok : null,
          captures: caps.filter((c) => c.sourceId === e.sourceId).length,
          pollsToday: mine.filter((p) => Date.parse(p.at) >= dayAgo).length,
        };
      });
    },
  };
}
