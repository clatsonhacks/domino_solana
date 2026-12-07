import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalJson, type ChainForecast, makeCommit, makeReveal, newSalt, parseChainSpec, sha256Hex } from "@domino/core";
import { assemble, atOrBefore, toMemos, buildLedger, decodeMessage, encodeMessage, makeRegister, type DominoMessage } from "../src/index.js";

/** Regression tests for attacks on open HCS topics (anyone can submit anything). */

const spec = parseChainSpec(
  JSON.parse(readFileSync(fileURLToPath(new URL("../../../specs/chains/fomc-2026-12.json", import.meta.url)), "utf8")),
);
const deadlineSec = Date.parse(spec.commitDeadline) / 1000;
const RESOLVER = "Pay9001111111111111111111111111111111111111";
const OPERATOR = "Pay1111111111111111111111111111111111111111";
const ATTACKER = "Pay6661111111111111111111111111111111111111";
const accounts = { honest: "Pay1011111111111111111111111111111111111111", attacker: ATTACKER };

const forecast = (agentId: string, p: unknown = 0.4): ChainForecast =>
  ({
    chainId: spec.id,
    agentId,
    root: { p },
    links: {
      dxy_up: { pGivenParent: 0.7, pGivenNotParent: 0.2 },
      btc_down: { pGivenParent: 0.6, pGivenNotParent: 0.3 },
      sol_down: { pGivenParent: 0.8, pGivenNotParent: 0.25 },
    },
  }) as ChainForecast;

let seq = 0;
const raw = (msg: unknown, tsSec: number, payer: string) => ({
  signature: `sig${++seq}`,
  slot: seq,
  blockTime: tsSec,
  payer,
  memo: `dm1|m${seq}|1/1|${Buffer.from(typeof msg === "string" ? msg : canonicalJson(msg)).toString("base64")}`,
});

describe("open-topic attacks", () => {
  it("a reveal with a bad salt or a non-numeric probability cannot break the ledger", () => {
    seq = 0;
    const salt = newSalt();
    const honest = forecast("honest");
    const bad = forecast("attacker", "not-a-number");
    const badHash = sha256Hex(canonicalJson({ forecast: bad, salt }));
    const records = assemble([
      raw(makeRegister(spec), deadlineSec - 100, OPERATOR),
      raw(makeCommit(honest, salt), deadlineSec - 50, accounts.honest),
      raw({ type: "commit", chainId: spec.id, agentId: "attacker", hash: badHash }, deadlineSec - 40, ATTACKER),
      raw(makeReveal(honest, salt), deadlineSec + 10, accounts.honest),
      raw({ type: "reveal", chainId: spec.id, agentId: "attacker", forecast: bad, salt }, deadlineSec + 11, ATTACKER),
      raw({ type: "reveal", chainId: spec.id, agentId: "attacker", forecast: forecast("attacker"), salt: "zz" }, deadlineSec + 12, ATTACKER),
      raw({ type: "commit", agentId: "x" }, deadlineSec - 30, "Pay9991111111111111111111111111111111111111"),
      raw("not json at all", deadlineSec - 30, "Pay9991111111111111111111111111111111111111"),
    ]);
    // Malformed messages are dropped at decode time.
    expect(records.map((r) => r.message.type)).toEqual(["register", "commit", "commit", "reveal"]);
    const ledger = buildLedger(records, { resolverAccountId: RESOLVER, agentAccounts: accounts });
    expect(ledger.agents.find((a) => a.agentId === "honest")!.forecast).toBeDefined();
    expect(ledger.agents.find((a) => a.agentId === "attacker")!.forecast).toBeUndefined();
  });

  it("rejects probabilities outside [0,1] and infinite values at decode", () => {
    const salt = newSalt();
    expect(decodeMessage(canonicalJson({ type: "reveal", chainId: spec.id, agentId: "a", forecast: forecast("a", 1.5), salt }))).toBeNull();
    expect(decodeMessage(canonicalJson({ type: "reveal", chainId: spec.id, agentId: "a", forecast: forecast("a"), salt }))).not.toBeNull();
  });

  it("a register front-run by another account is ignored when the registrar is pinned", () => {
    seq = 0;
    const forged = { ...spec, commitDeadline: "2099-01-01T00:00:00Z" };
    const records = assemble([
      raw({ type: "register", spec: forged, specHash: sha256Hex(canonicalJson(forged)) }, deadlineSec - 200, ATTACKER),
      raw(makeRegister(spec), deadlineSec - 100, OPERATOR),
    ]);
    const ledger = buildLedger(records, { resolverAccountId: RESOLVER, agentAccounts: {}, registrarAccountId: OPERATOR });
    expect(ledger.spec.commitDeadline).toBe(spec.commitDeadline);
    expect(() => buildLedger(records, { resolverAccountId: RESOLVER, agentAccounts: {}, registrarAccountId: OPERATOR, registerSeq: 1 })).toThrow();
  });

  it("a reveal before the deadline does not count (no early publication)", () => {
    seq = 0;
    const salt = newSalt();
    const f = forecast("honest");
    const records = assemble([
      raw(makeRegister(spec), deadlineSec - 100, OPERATOR),
      raw(makeCommit(f, salt), deadlineSec - 50, accounts.honest),
      raw(makeReveal(f, salt), deadlineSec - 10, accounts.honest),
    ]);
    const ledger = buildLedger(records, { resolverAccountId: RESOLVER, agentAccounts: accounts });
    expect(ledger.agents[0]!.forecast).toBeUndefined();
    expect(ledger.rejected[0]!.reason).toMatch(/before the commit deadline/);
  });

  it("deadline comparison is exact to the nanosecond", () => {
    const ms = deadlineSec * 1000;
    expect(atOrBefore(`${deadlineSec}.000000000`, ms)).toBe(true);
    expect(atOrBefore(`${deadlineSec}.000000001`, ms)).toBe(false);
    expect(atOrBefore(`${deadlineSec - 1}.999999999`, ms)).toBe(true);
  });

  it("a chunked message interleaved with another is reassembled", () => {
    seq = 0;
    const bytes = encodeMessage(makeRegister(spec));
    const [c1, c2] = toMemos(bytes, "reg", Math.ceil(bytes.length / 2));
    expect(c2).toBeDefined();
    const chunk = (memo: string, n: number) => ({ signature: `c${n}`, slot: n, blockTime: deadlineSec - 100 + n, payer: OPERATOR, memo });
    const other = raw({ type: "commit", chainId: spec.id, agentId: "honest", hash: "a".repeat(64) }, deadlineSec - 99, accounts.honest);
    const all = assemble([chunk(c1!, 1), other, chunk(c2!, 2)]);
    expect(all.map((r) => r.message.type).sort()).toEqual(["commit", "register"]);
    void (null as unknown as DominoMessage);
  });
});
