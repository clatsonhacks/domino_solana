import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import { assemble, keypairJson, loadKeypair, newTopic, postMessage, readTopicRaw, type DominoMessage, type RawMemo, type TopicRecord, connectionFor } from "@domino/solana";
import type { Signer } from "./config.js";

/** Writes to the on-chain topic log. Faked in tests. */
export interface TopicWriter {
  createTopic(memo: string): Promise<string>;
  submit(as: Signer, topicId: string, msg: DominoMessage): Promise<{ sequenceNumber: number }>;
}

/** Reads topics from the chain. Faked in tests. */
export interface TopicReader {
  read(topicId: string): Promise<TopicRecord[]>;
}

/**
 * Posts messages as Memo transactions. A topic is an address whose key co-signs every message
 * posted to it; the topic keys are kept in a local file (never committed) so only Domino can
 * post to its topics, while the payer of each transaction is the message's author.
 */
export class SolanaWriter implements TopicWriter {
  private readonly conn: Connection;
  private readonly signers = new Map<string, Keypair>();
  private topics: Record<string, string> = {};

  private readonly reader: SolanaReader;

  constructor(
    rpcUrl: string,
    private readonly topicKeysFile: string,
    reader?: SolanaReader,
  ) {
    this.conn = connectionFor(rpcUrl);
    this.reader = reader ?? new SolanaReader(rpcUrl, 0);
    try {
      this.topics = JSON.parse(readFileSync(topicKeysFile, "utf8")) as Record<string, string>;
    } catch {
      this.topics = {};
    }
  }

  private keypair(as: Signer): Keypair {
    let k = this.signers.get(as.accountId);
    if (!k) {
      k = loadKeypair(as.privateKey);
      this.signers.set(as.accountId, k);
    }
    return k;
  }

  async createTopic(_memo: string): Promise<string> {
    const t = newTopic();
    this.topics[t.address] = keypairJson(t.keypair);
    mkdirSync(dirname(this.topicKeysFile), { recursive: true });
    writeFileSync(this.topicKeysFile, JSON.stringify(this.topics, null, 2));
    return t.address;
  }

  async submit(as: Signer, topicId: string, msg: DominoMessage) {
    let secret = this.topics[topicId];
    if (!secret) {
      // Another process (the API, the daemon or the MCP server) may have created the topic since we loaded the keys.
      try {
        this.topics = JSON.parse(readFileSync(this.topicKeysFile, "utf8")) as Record<string, string>;
      } catch {}
      secret = this.topics[topicId];
    }
    if (!secret) throw new Error(`no key for topic ${topicId}`);
    await postMessage(this.conn, this.keypair(as), loadKeypair(secret), msg);
    // Sequence numbers are positions in the assembled log; read only what is new since the last post.
    // The message is on chain now: if the RPC is too busy to tell us where, report 0 (posted, position
    // unknown) rather than fail, or the caller would think nothing was posted and post it again.
    this.reader.invalidate(topicId);
    try {
      const records = await this.reader.read(topicId);
      return { sequenceNumber: records.at(-1)?.sequenceNumber ?? 0 };
    } catch {
      return { sequenceNumber: 0 };
    }
  }

  close() {}
}

/**
 * Topic reader with a short cache and incremental fetches: after the first read only signatures
 * newer than the last one seen are requested, and the whole topic is re-assembled, so a chunked
 * message interleaved with others is never lost.
 */
export class SolanaReader implements TopicReader {
  private readonly conn: Connection;
  private readonly cache = new Map<string, { at: number; raw: RawMemo[]; records: TopicRecord[] }>();
  private readonly inflight = new Map<string, Promise<TopicRecord[]>>();
  /**
   * @param cacheDir where memos already read are kept. Memos never change once confirmed, so the API,
   * the daemon and the MCP server share them on disk and each only asks the RPC for what is new.
   */
  constructor(
    rpcUrl: string,
    private readonly ttlMs = 4000,
    private readonly cacheDir?: string,
  ) {
    this.conn = connectionFor(rpcUrl);
  }

  async read(topicId: string): Promise<TopicRecord[]> {
    const hit = this.cache.get(topicId);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.records;
    // one RPC read per topic at a time, however many callers ask
    let p = this.inflight.get(topicId);
    if (!p) {
      p = this.refresh(topicId).finally(() => this.inflight.delete(topicId));
      this.inflight.set(topicId, p);
    }
    return p;
  }

  private async refresh(topicId: string): Promise<TopicRecord[]> {
    let known = this.cache.get(topicId)?.raw;
    const disk = this.load(topicId);
    if (disk && (!known || disk.length > known.length)) known = disk;
    // A cache without the register message missed it (read before the node had it): read the topic again.
    const reread = !!known?.length && !assemble(known).some((r) => r.message.type === "register");
    if (reread) known = undefined;
    const fresh = await readTopicRaw(this.conn, topicId, { after: known?.at(-1)?.signature });
    if (reread) console.log(`topic ${topicId}: cache had no register message; read again from the start: ${fresh.length} memos, ${assemble(fresh).length} messages`);
    const raw = known ? [...known, ...fresh] : fresh;
    const records = assemble(raw);
    this.cache.set(topicId, { at: Date.now(), raw, records });
    if (fresh.length) this.save(topicId, raw);
    return records;
  }

  private file(topicId: string) {
    return this.cacheDir && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(topicId) ? join(this.cacheDir, `${topicId}.json`) : undefined;
  }

  private load(topicId: string): RawMemo[] | undefined {
    const f = this.file(topicId);
    if (!f) return undefined;
    try {
      return JSON.parse(readFileSync(f, "utf8")) as RawMemo[];
    } catch {
      return undefined;
    }
  }

  private save(topicId: string, raw: RawMemo[]) {
    const f = this.file(topicId);
    if (!f) return;
    try {
      mkdirSync(dirname(f), { recursive: true });
      const tmp = `${f}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(raw));
      renameSync(tmp, f);
    } catch {
      // the cache is an optimisation; a failed write only means the next read asks the RPC again
    }
  }

  invalidate(topicId: string) {
    const hit = this.cache.get(topicId);
    if (hit) hit.at = 0;
  }
}
