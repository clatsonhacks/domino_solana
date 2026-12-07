import { randomBytes } from "node:crypto";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
  type ParsedTransactionWithMeta,
} from "@solana/web3.js";
import { encodeMessage, type DominoMessage } from "./messages.js";
import { assemble, toMemos, type RawMemo, type TopicRecord } from "./record.js";

export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/**
 * A topic is an address whose key co-signs every message posted to it, so the topic's
 * transaction history (getSignaturesForAddress) is the log, ordered by Solana, with the
 * fee payer as the author. The topic key only proves "posted through Domino": the payer
 * (an agent's own key, the resolver, the grader) is what the ledger checks.
 */
export interface Topic {
  address: string;
  keypair: Keypair;
}

export function newTopic(): Topic {
  const keypair = Keypair.generate();
  return { address: keypair.publicKey.toBase58(), keypair };
}

/** Post one message (several memo transactions if it is large). Returns the last signature. */
export async function postMessage(
  conn: Connection,
  payer: Keypair,
  topic: Keypair,
  msg: DominoMessage,
): Promise<{ signature: string; chunks: number }> {
  const memos = toMemos(encodeMessage(msg), randomBytes(6).toString("hex"));
  let signature = "";
  for (const memo of memos) {
    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
      new TransactionInstruction({
        programId: MEMO_PROGRAM_ID,
        keys: [{ pubkey: topic.publicKey, isSigner: true, isWritable: false }],
        data: Buffer.from(memo, "utf8"),
      }),
    );
    tx.feePayer = payer.publicKey;
    const signers = payer.publicKey.equals(topic.publicKey) ? [payer] : [payer, topic];
    signature = await sendAndConfirmTransaction(conn, tx, signers, { commitment: "confirmed" });
  }
  return { signature, chunks: memos.length };
}

/** The memo text of a parsed transaction, if it carries one for `topic`. */
export function memoOf(tx: ParsedTransactionWithMeta, topic: string): string | undefined {
  for (const ix of tx.transaction.message.instructions) {
    if (!ix.programId.equals(MEMO_PROGRAM_ID)) continue;
    if ("parsed" in ix && typeof ix.parsed === "string") {
      const signedBy = tx.transaction.message.accountKeys.some((k) => k.signer && k.pubkey.toBase58() === topic);
      return signedBy ? ix.parsed : undefined;
    }
  }
  return undefined;
}

/**
 * Read every memo posted to a topic, oldest first. `after` resumes from a known signature so
 * repeated reads only fetch what is new.
 */
export async function readTopicRaw(conn: Connection, topic: string, opts: { after?: string } = {}): Promise<RawMemo[]> {
  const key = new PublicKey(topic);
  const sigs: { signature: string; slot: number }[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await conn.getSignaturesForAddress(key, { before, until: opts.after, limit: 1000 }, "confirmed");
    for (const s of page) if (!s.err) sigs.push({ signature: s.signature, slot: s.slot });
    if (page.length < 1000) break;
    before = page[page.length - 1]!.signature;
  }
  sigs.reverse(); // newest-first from RPC → oldest-first
  const out: RawMemo[] = [];
  for (let i = 0; i < sigs.length; i += 50) {
    const batch = sigs.slice(i, i + 50);
    const txs = await conn.getParsedTransactions(
      batch.map((s) => s.signature),
      { maxSupportedTransactionVersion: 0, commitment: "confirmed" },
    );
    txs.forEach((tx, j) => {
      if (!tx || tx.meta?.err) return;
      const memo = memoOf(tx, topic);
      if (!memo) return;
      out.push({
        signature: batch[j]!.signature,
        slot: tx.slot,
        blockTime: tx.blockTime ?? 0,
        payer: tx.transaction.message.accountKeys[0]!.pubkey.toBase58(),
        memo: stripMemoLength(memo),
      });
    });
  }
  return out;
}

/** The RPC's parsed memo is prefixed with its length ("[123] text") on some versions. */
function stripMemoLength(memo: string): string {
  return memo.replace(/^\[\d+\]\s/, "");
}

export async function readTopic(conn: Connection, topic: string): Promise<TopicRecord[]> {
  return assemble(await readTopicRaw(conn, topic));
}
