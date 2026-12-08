import { Keypair } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { MEMO_PROGRAM_ID, readTopicRaw } from "../src/topic.js";

const topic = Keypair.generate().publicKey;
const payer = Keypair.generate().publicKey;
const tx = (memo: string, slot: number) => ({
  slot,
  blockTime: 1,
  meta: { err: null },
  transaction: {
    message: {
      accountKeys: [
        { pubkey: payer, signer: true },
        { pubkey: topic, signer: true },
      ],
      instructions: [{ programId: MEMO_PROGRAM_ID, parsed: memo }],
    },
  },
});

/** Three memos on the topic; the node does not have the first one yet on the first read. */
function fakeConn() {
  let firstRead = true;
  const sigs = ["s3", "s2", "s1"]; // newest first, like the RPC
  return {
    rpcEndpoint: "http://127.0.0.1:8899",
    async getSignaturesForAddress(_k: unknown, o: { until?: string }) {
      const cut = o.until ? sigs.indexOf(o.until) : sigs.length;
      return sigs.slice(0, cut).map((signature, i) => ({ signature, slot: 10 - i, err: null }));
    },
    async getParsedTransaction(sig: string) {
      if (sig === "s1" && firstRead) {
        firstRead = false;
        return null;
      }
      return tx(`memo-${sig}`, Number(sig.slice(1)));
    },
  };
}

describe("readTopicRaw", () => {
  it("stops at a transaction the node does not have yet, so the next read picks it up", async () => {
    const conn = fakeConn() as any;
    const first = await readTopicRaw(conn, topic.toBase58());
    expect(first).toEqual([]);
    const second = await readTopicRaw(conn, topic.toBase58(), { after: first.at(-1)?.signature });
    expect(second.map((m) => m.memo)).toEqual(["memo-s1", "memo-s2", "memo-s3"]);
  });
});
