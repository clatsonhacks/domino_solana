import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import { assemble, keypairJson, loadKeypair, newTopic, postMessage, readTopicRaw, type DominoMessage, type RawMemo, type TopicRecord } from "@domino/solana";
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

  constructor(
    rpcUrl: string,
    private readonly topicKeysFile: string,
  ) {
    this.conn = new Connection(rpcUrl, "confirmed");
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
    const secret = this.topics[topicId];
    if (!secret) throw new Error(`no key for topic ${topicId}`);
    await postMessage(this.conn, this.keypair(as), loadKeypair(secret), msg);
    // Sequence numbers are positions in the assembled log; the caller re-reads to learn it.
    const records = assemble(await readTopicRaw(this.conn, topicId));
    return { sequenceNumber: records.at(-1)?.sequenceNumber ?? 0 };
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
  constructor(
    rpcUrl: string,
    private readonly ttlMs = 4000,
  ) {
    this.conn = new Connection(rpcUrl, "confirmed");
  }

  async read(topicId: string): Promise<TopicRecord[]> {
    const hit = this.cache.get(topicId);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.records;
    const last = hit?.raw.at(-1)?.signature;
    const fresh = await readTopicRaw(this.conn, topicId, { after: last });
    const raw = hit ? [...hit.raw, ...fresh] : fresh;
    const records = assemble(raw);
    this.cache.set(topicId, { at: Date.now(), raw, records });
    return records;
  }

  invalidate(topicId: string) {
    const hit = this.cache.get(topicId);
    if (hit) hit.at = 0;
  }
}
