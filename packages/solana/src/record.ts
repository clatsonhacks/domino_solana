import { decodeMessage, type DominoMessage } from "./messages.js";

/** One message on a topic, in the order Solana confirmed it. */
export interface TopicRecord {
  /** 1-based position of the message's last memo among all memos on the topic, valid or not. */
  sequenceNumber: number;
  /** Block time of the slot that included the message, as "seconds.nanos". */
  consensusTimestamp: string;
  /** Fee payer of the transaction: the address that posted the message. */
  payer: string;
  /** Signature of the transaction that carried the message (its last chunk). */
  signature: string;
  message: DominoMessage;
}

/** One memo as read from chain, before chunks are joined. */
export interface RawMemo {
  signature: string;
  slot: number;
  blockTime: number;
  payer: string;
  memo: string;
}

/** Memo wire format: `dm1|<message id>|<chunk>/<total>|<base64 chunk>`. */
export const MEMO_PREFIX = "dm1";

export function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Convert a timestamp "seconds.nanos" to milliseconds. */
export function consensusMs(ts: string): number {
  const [s, n = "0"] = ts.split(".");
  return Number(s) * 1000 + Math.floor(Number(n.padEnd(9, "0")) / 1e6);
}

/** Timestamp as integer nanoseconds (exact; no float rounding). */
export function consensusNs(ts: string): bigint {
  const [s, n = "0"] = ts.split(".");
  return BigInt(s!) * 1_000_000_000n + BigInt(n.padEnd(9, "0").slice(0, 9));
}

/** True when the timestamp is at or before the instant `ms` (exact to the nanosecond). */
export function atOrBefore(ts: string, ms: number): boolean {
  return consensusNs(ts) <= BigInt(ms) * 1_000_000n;
}

/** Split an encoded message into memo strings that each fit in one transaction. */
export function toMemos(bytes: Uint8Array, id: string, chunkBytes = 480): string[] {
  const total = Math.max(1, Math.ceil(bytes.length / chunkBytes));
  return Array.from({ length: total }, (_, i) =>
    [MEMO_PREFIX, id, `${i + 1}/${total}`, toBase64(bytes.subarray(i * chunkBytes, (i + 1) * chunkBytes))].join("|"),
  );
}

/**
 * Join memos (in chain order) into messages. A chunked message counts from its last chunk and
 * only if every chunk was posted by the same payer; malformed memos are ignored.
 */
export function assemble(raw: RawMemo[]): TopicRecord[] {
  const out: TopicRecord[] = [];
  const pending = new Map<string, { parts: (string | undefined)[]; got: number }>();
  for (const [index, m] of raw.entries()) {
    const [prefix, id, pos, data] = m.memo.split("|");
    if (prefix !== MEMO_PREFIX || !id || !pos || data === undefined) continue;
    const [i, total] = pos.split("/").map(Number);
    if (!Number.isInteger(i) || !Number.isInteger(total) || i! < 1 || i! > total! || total! > 64) continue;
    const key = `${m.payer}:${id}`;
    const p = pending.get(key) ?? { parts: new Array<string | undefined>(total!).fill(undefined), got: 0 };
    if (p.parts.length !== total || p.parts[i! - 1] !== undefined) continue;
    p.parts[i! - 1] = data;
    p.got++;
    pending.set(key, p);
    if (p.got < total!) continue;
    pending.delete(key);
    let bytes: Uint8Array;
    try {
      const chunks = p.parts.map((c) => fromBase64(c!));
      bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.length;
      }
    } catch {
      continue;
    }
    const message = decodeMessage(bytes);
    if (!message) continue;
    out.push({
      sequenceNumber: index + 1,
      consensusTimestamp: `${m.blockTime}.000000000`,
      payer: m.payer,
      signature: m.signature,
      message,
    });
  }
  return out.sort((a, b) => a.sequenceNumber - b.sequenceNumber);
}
