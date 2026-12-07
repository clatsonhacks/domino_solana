import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { ChainForecast } from "./forecast.js";

/**
 * Commit-reveal for forecasts, sealed on Solana by the registry program.
 * Commit: sha256 over canonical JSON of {forecast, salt}. Only the hash goes on-chain
 * before the event, so other agents cannot copy it and the agent cannot change it later.
 * Reveal: the forecast and salt, published after the chain's last window closes.
 */

/** JSON with object keys sorted recursively, so the same value always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** sha256 of a UTF-8 string, hex. Works in Node and browsers (used by the dashboard's verifier). */
export function sha256Hex(text: string): string {
  return bytesToHex(sha256(utf8ToBytes(text)));
}

export function newSalt(): string {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return bytesToHex(b);
}

export function commitHash(forecast: ChainForecast, salt: string): string {
  if (!/^[0-9a-f]{64}$/.test(salt)) throw new Error("salt must be 32 bytes of lowercase hex");
  return sha256Hex(canonicalJson({ forecast, salt }));
}

export interface CommitMessage {
  type: "commit";
  chainId: string;
  agentId: string;
  hash: string;
}

export interface RevealMessage {
  type: "reveal";
  chainId: string;
  agentId: string;
  forecast: ChainForecast;
  salt: string;
}

export function makeCommit(forecast: ChainForecast, salt: string): CommitMessage {
  return { type: "commit", chainId: forecast.chainId, agentId: forecast.agentId, hash: commitHash(forecast, salt) };
}

export function makeReveal(forecast: ChainForecast, salt: string): RevealMessage {
  return { type: "reveal", chainId: forecast.chainId, agentId: forecast.agentId, forecast, salt };
}

/** True if the reveal matches the commit and belongs to the same agent and chain. */
export function verifyReveal(commit: CommitMessage, reveal: RevealMessage): boolean {
  return (
    commit.chainId === reveal.chainId &&
    commit.agentId === reveal.agentId &&
    reveal.forecast.chainId === commit.chainId &&
    reveal.forecast.agentId === commit.agentId &&
    commitHash(reveal.forecast, reveal.salt) === commit.hash
  );
}
