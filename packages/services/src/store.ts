import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ChainSpec } from "@domino/core";
import type { RoundResult } from "@domino/agents";
import type { GradeMessage } from "@domino/solana";

export interface ChainEntry {
  chainId: string;
  topicId: string;
  specHash: string;
  registerSeq: number;
  registeredAt: string;
  spec: ChainSpec;
}

export interface KalshiSnapshot {
  nodeId: string;
  at: "start" | "end";
  probability: number;
  observedAt: number;
}

/** Frozen grade messages for a chain, plus the sequence number each was posted at. */
export interface GradePlan {
  chainId: string;
  createdAt: string;
  grades: { message: GradeMessage; seq?: number }[];
}

/** Operator-local state: which chains exist, round transcripts, Kalshi snapshots. Everything public is on the topic log. */
export class DataStore {
  constructor(readonly dir: string) {}

  private async readJson<T>(path: string, fallback: T): Promise<T> {
    try {
      return JSON.parse(await readFile(join(this.dir, path), "utf8")) as T;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
      throw e;
    }
  }

  /** Atomic write: temp file then rename, so a crash never leaves half a file. */
  private async writeJson(path: string, value: unknown): Promise<void> {
    const full = join(this.dir, path);
    await mkdir(dirname(full), { recursive: true });
    const tmp = `${full}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(value, null, 2));
    await rename(tmp, full);
  }

  chains(): Promise<ChainEntry[]> {
    return this.readJson<ChainEntry[]>("chains.json", []);
  }

  async chain(chainId: string): Promise<ChainEntry | undefined> {
    return (await this.chains()).find((c) => c.chainId === chainId);
  }

  async addChain(entry: ChainEntry): Promise<void> {
    const all = await this.chains();
    if (all.some((c) => c.chainId === entry.chainId)) throw new Error(`chain ${entry.chainId} already registered`);
    await this.writeJson("chains.json", [...all, entry]);
  }

  /** Replace a chain's local record (e.g. to attach a market request). The spec itself never changes. */
  async updateChain(entry: ChainEntry): Promise<void> {
    const all = await this.chains();
    const i = all.findIndex((c) => c.chainId === entry.chainId);
    if (i < 0) throw new Error(`unknown chain ${entry.chainId}`);
    if (all[i]!.specHash !== entry.specHash) throw new Error("the spec of a registered chain cannot change");
    all[i] = entry;
    await this.writeJson("chains.json", all);
  }

  round(chainId: string): Promise<RoundResult | undefined> {
    return this.readJson<RoundResult | undefined>(`rounds/${chainId}.json`, undefined);
  }

  saveRound(r: RoundResult): Promise<void> {
    return this.writeJson(`rounds/${r.chainId}.json`, r);
  }

  kalshiSnapshots(chainId: string): Promise<KalshiSnapshot[]> {
    return this.readJson<KalshiSnapshot[]>(`kalshi/${chainId}.json`, []);
  }

  async addKalshiSnapshot(chainId: string, s: KalshiSnapshot): Promise<void> {
    const all = await this.kalshiSnapshots(chainId);
    if (all.some((x) => x.nodeId === s.nodeId && x.at === s.at)) return;
    await this.writeJson(`kalshi/${chainId}.json`, [...all, s]);
  }

  /** The grading plan for a chain, written once before any grade is posted and never recomputed. */
  gradePlan(chainId: string): Promise<GradePlan | undefined> {
    return this.readJson<GradePlan | undefined>(`grades/${chainId}.json`, undefined);
  }

  saveGradePlan(plan: GradePlan): Promise<void> {
    return this.writeJson(`grades/${plan.chainId}.json`, plan);
  }

  commitsDir(): string {
    return join(this.dir, "commits");
  }
}
