import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type ChainForecast, makeCommit, makeReveal, newSalt, parseChainSpec } from "@domino/core";
import { assemble, buildLedger, toMemos, consensusMs, decodeMessage, encodeMessage, makeRegister, type DominoMessage } from "../src/index.js";

const spec = parseChainSpec(
  JSON.parse(readFileSync(fileURLToPath(new URL("../../../specs/chains/fomc-2026-12.json", import.meta.url)), "utf8")),
);
const deadlineSec = Date.parse(spec.commitDeadline) / 1000;

const forecast = (agentId: string): ChainForecast => ({
  chainId: spec.id,
  agentId,
  root: { p: 0.4 },
  links: {
    dxy_up: { pGivenParent: 0.7, pGivenNotParent: 0.2 },
    btc_down: { pGivenParent: 0.6, pGivenNotParent: 0.3 },
    sol_down: { pGivenParent: 0.8, pGivenNotParent: 0.25 },
  },
});

const OPERATOR = "Pay1111111111111111111111111111111111111111";
const RESOLVER = "Pay9001111111111111111111111111111111111111";
const accounts = { "agent-a": "Pay1011111111111111111111111111111111111111", "agent-b": "Pay1021111111111111111111111111111111111111", "agent-c": "Pay1031111111111111111111111111111111111111" };

let seq = 0;
const rec = (msg: DominoMessage, tsSec: number, payer: string) => ({
  signature: `sig${++seq}`,
  slot: seq,
  blockTime: tsSec,
  payer,
  memo: `dm1|m${seq}|1/1|${Buffer.from(encodeMessage(msg)).toString("base64")}`,
});

describe("message encoding", () => {
  it("round-trips and ignores foreign messages", () => {
    const m = makeRegister(spec);
    expect(decodeMessage(encodeMessage(m))).toEqual(m);
    expect(decodeMessage("hello")).toBeNull();
    expect(decodeMessage('{"type":"other"}')).toBeNull();
  });
  it("parses consensus timestamps", () => {
    expect(consensusMs("1765300000.123456789")).toBe(1765300000123);
  });
});

describe("buildLedger", () => {
  it("applies commit deadline, identity, reveal and resolver rules", () => {
    seq = 0;
    const saltA = newSalt();
    const saltB = newSalt();
    const saltC = newSalt();
    const raw = [
      rec(makeRegister(spec), deadlineSec - 3600, "Pay1111111111111111111111111111111111111111"),
      rec(makeCommit(forecast("agent-a"), saltA), deadlineSec - 60, accounts["agent-a"]),
      rec(makeCommit(forecast("agent-b"), saltB), deadlineSec - 30, accounts["agent-b"]),
      // impersonation: agent-c's commit paid by agent-a's account
      rec(makeCommit(forecast("agent-c"), saltC), deadlineSec - 20, accounts["agent-a"]),
      // late commit
      rec(makeCommit(forecast("agent-c"), saltC), deadlineSec + 1, accounts["agent-c"]),
      // duplicate commit
      rec(makeCommit(forecast("agent-a"), newSalt()), deadlineSec - 10, accounts["agent-a"]),
      rec({ type: "resolution", chainId: spec.id, nodeId: "us2y_up", resolution: { status: "resolved", happened: true, detail: "" }, evidence: [] }, deadlineSec + 4000, RESOLVER),
      // resolution from someone else is ignored
      rec({ type: "resolution", chainId: spec.id, nodeId: "dxy_up", resolution: { status: "resolved", happened: false, detail: "" }, evidence: [] }, deadlineSec + 8000, "Pay6661111111111111111111111111111111111111"),
      rec({ type: "resolution", chainId: spec.id, nodeId: "dxy_up", resolution: { status: "resolved", happened: true, detail: "" }, evidence: [] }, deadlineSec + 8000, RESOLVER),
      rec({ type: "resolution", chainId: spec.id, nodeId: "btc_down", resolution: { status: "invalid", reason: "stale print" }, evidence: [] }, deadlineSec + 9000, RESOLVER),
      // retrying an invalid node until a convenient outcome appears is rejected
      rec({ type: "resolution", chainId: spec.id, nodeId: "btc_down", resolution: { status: "resolved", happened: true, detail: "" }, evidence: [] }, deadlineSec + 9500, RESOLVER),
      // needs_review can be followed by a final resolution
      rec({ type: "resolution", chainId: spec.id, nodeId: "sol_down", resolution: { status: "needs_review", reason: "1/2 votes" }, evidence: [] }, deadlineSec + 9600, RESOLVER),
      rec({ type: "resolution", chainId: spec.id, nodeId: "sol_down", resolution: { status: "resolved", happened: false, detail: "" }, evidence: [] }, deadlineSec + 9700, RESOLVER),
      rec(makeReveal(forecast("agent-a"), saltA), deadlineSec + 20000, accounts["agent-a"]),
      // agent-b reveals a different forecast than committed
      rec(makeReveal({ ...forecast("agent-b"), root: { p: 0.9 } }, saltB), deadlineSec + 20000, accounts["agent-b"]),
    ];
    const ledger = buildLedger(assemble(raw), { resolverAccountId: RESOLVER, agentAccounts: accounts });

    expect(ledger.agents.map((a) => a.agentId)).toEqual(["agent-a", "agent-b"]);
    expect(ledger.agents.find((a) => a.agentId === "agent-a")!.forecast).toBeDefined();
    expect(ledger.agents.find((a) => a.agentId === "agent-b")!.forecast).toBeUndefined();
    expect(ledger.outcomes).toEqual({ us2y_up: true, dxy_up: true, sol_down: false });
    expect(ledger.unresolved).toEqual([{ nodeId: "btc_down", reason: "invalid: stale print" }]);
    const reasons = ledger.rejected.map((r) => r.reason).join(" | ");
    expect(reasons).toContain("commit for agent-c not paid by its registered account");
    expect(reasons).toContain("late commit from agent-c");
    expect(reasons).toContain("duplicate commit from agent-a");
    expect(reasons).toContain("resolution from non-resolver Pay6661111111111111111111111111111111111111");
    expect(reasons).toContain("node btc_down already decided");
    expect(reasons).toContain("reveal does not match commit for agent-b");
  });

  it("reassembles chunked messages, in any order", () => {
    const memos = toMemos(encodeMessage(makeRegister(spec)), "reg1", 300);
    expect(memos.length).toBeGreaterThan(1);
    const raw = memos.map((memo, i) => ({ signature: `c${i}`, slot: 100 + i, blockTime: 100 + i, payer: OPERATOR, memo }));
    const out = assemble([...raw].reverse());
    expect(out).toHaveLength(1);
    expect(out[0]!.message.type).toBe("register");
    expect(out[0]!.signature).toBe("c0");
  });

  it("ignores a chunk posted by a different payer", () => {
    const memos = toMemos(encodeMessage(makeRegister(spec)), "reg2", 300);
    const raw = memos.map((memo, i) => ({ signature: `d${i}`, slot: i, blockTime: i, payer: i === 0 ? OPERATOR : RESOLVER, memo }));
    expect(assemble(raw)).toHaveLength(0);
  });

  it("rejects a tampered register message", () => {
    const reg = makeRegister(spec);
    reg.specHash = "0".repeat(64);
    expect(() => buildLedger(assemble([rec(reg, 1, "Pay1111111111111111111111111111111111111111")]), { resolverAccountId: RESOLVER, agentAccounts: accounts })).toThrow(/hash mismatch/);
  });
});
