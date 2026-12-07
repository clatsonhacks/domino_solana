import { assemble, encodeMessage, toMemos, type DominoMessage, type RawMemo, type TopicRecord } from "@domino/solana";
import type { Signer } from "./config.js";
import type { TopicWriter, TopicReader } from "./io.js";

/**
 * In-memory topic log for tests. Messages are stored exactly as they are read from chain (memo
 * chunks with a signature, slot, block time and payer), so every reader path — ledger, grading,
 * read model — runs the same code it runs against devnet.
 */
export class MemoryTopics implements TopicWriter, TopicReader {
  private readonly topics = new Map<string, RawMemo[]>();
  private nonce = 0;
  private nextId = 0;

  async createTopic(): Promise<string> {
    const id = `Topic${String(++this.nextId).padStart(4, "0")}${"1".repeat(28)}`;
    this.topics.set(id, []);
    return id;
  }

  async submit(as: Signer, topicId: string, msg: DominoMessage): Promise<{ sequenceNumber: number }> {
    const raw = this.topics.get(topicId);
    if (!raw) throw new Error(`unknown topic ${topicId}`);
    const blockTime = Math.floor(Date.now() / 1000);
    for (const memo of toMemos(encodeMessage(msg), `m${++this.nonce}`)) {
      raw.push({ signature: `sig${this.nonce}_${raw.length}`, slot: raw.length + 1, blockTime, payer: as.accountId, memo });
    }
    return { sequenceNumber: assemble(raw).at(-1)!.sequenceNumber };
  }

  async read(topicId: string): Promise<TopicRecord[]> {
    return assemble(this.topics.get(topicId) ?? []);
  }
}
