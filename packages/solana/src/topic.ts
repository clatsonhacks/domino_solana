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
    const page = await withBackoff(() => conn.getSignaturesForAddress(key, { before, until: opts.after, limit: 1000 }, "confirmed"));
    for (const s of page) if (!s.err) sigs.push({ signature: s.signature, slot: s.slot });
    if (page.length < 1000) break;
    before = page[page.length - 1]!.signature;
  }
  sigs.reverse(); // newest-first from RPC → oldest-first
  const out: RawMemo[] = [];
  // One transaction at a time, paced: the public devnet RPC allows about ten getTransaction calls per
  // ten seconds per IP and refuses batches outright. Readers cache what they read, so this cost is paid once.
  for (let i = 0; i < sigs.length; i += TX_BATCH) {
    const batch = sigs.slice(i, i + TX_BATCH);
    const txs: (ParsedTransactionWithMeta | null)[] = [];
    let stopped = false;
    for (const s of batch) {
      try {
        const tx = await getTransactionPaced(conn, s.signature);
        // A just-confirmed transaction can be missing on the node that answered. Stop here rather than
        // skip it: the caller resumes after the last memo it got, so a skipped one would be lost for good.
        if (!tx) {
          stopped = true;
          break;
        }
        txs.push(tx);
      } catch (e) {
        // Keep what was read, oldest first: the caller resumes after the last memo next time.
        if (i === 0 && txs.length === 0) throw e;
        stopped = true;
        break;
      }
    }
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
    if (stopped) break;
  }
  return out;
}

const TX_BATCH = 10;

/** Minimum gap between getTransaction calls in this process: on the public endpoints only, unless set. */
function txGapMs(conn: Connection): number {
  const set = Number(process.env.RPC_TX_INTERVAL_MS);
  if (Number.isFinite(set) && set >= 0 && process.env.RPC_TX_INTERVAL_MS !== undefined) return set;
  return /api\.(devnet|testnet|mainnet-beta)\.solana\.com/.test(conn.rpcEndpoint) ? 1500 : 0;
}
let nextTxAt = 0;

/** getParsedTransaction, spaced out on rate-limited public RPCs and retried when the RPC is busy. */
export async function getTransactionPaced(conn: Connection, signature: string): Promise<ParsedTransactionWithMeta | null> {
  const gap = txGapMs(conn);
  if (gap > 0) {
    const now = Date.now();
    const at = Math.max(now, nextTxAt);
    nextTxAt = at + gap;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }
  return withBackoff(() => conn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }), 6, gap > 0 ? 2000 : 500);
}

/** Retry a call the RPC refused for load (429 / "too many requests"), waiting longer each time. */
export async function withBackoff<T>(f: () => Promise<T>, tries = 5, baseMs = 500): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      const busy = /429|too many requests|rate limit/i.test(String((e as Error)?.message ?? e));
      if (!busy || i >= tries - 1) throw e;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** i + Math.random() * 250));
    }
  }
}

/** The RPC's parsed memo is prefixed with its length ("[123] text") on some versions. */
function stripMemoLength(memo: string): string {
  return memo.replace(/^\[\d+\]\s/, "");
}

export async function readTopic(conn: Connection, topic: string): Promise<TopicRecord[]> {
  return assemble(await readTopicRaw(conn, topic));
}
