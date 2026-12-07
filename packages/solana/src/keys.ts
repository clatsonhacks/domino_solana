import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";

/**
 * Load a keypair from a JSON byte-array file (the Solana CLI format) or from an inline
 * JSON array. Keys never come from the repo: keys/ and .env are gitignored.
 */
export function loadKeypair(source: string): Keypair {
  const text = source.trim().startsWith("[") ? source : readFileSync(source, "utf8");
  const bytes = JSON.parse(text) as number[];
  if (!Array.isArray(bytes) || bytes.length !== 64) throw new Error("a keypair is a JSON array of 64 bytes");
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}

export function keypairJson(k: Keypair): string {
  return JSON.stringify(Array.from(k.secretKey));
}
