import { parseChainSpec, type ChainForecast, type ChainSpec } from "@domino/core";
import {
  BASELINE_AGENT_ID,
  baselineForecast,
  CommitStore,
  gatherEvidence,
  runRound,
  SPECIALISTS,
  type ForecastModel,
  type RoundOptions,
  type RoundResult,
} from "@domino/agents";
import { buildLedger, makeRegister, type ActionMessage, type AgentMessage, type ChainLedger, type GradeMessage, type PayoutMessage, type TopicRecord } from "@domino/solana";
import type { Config, Signer } from "./config.js";
import {
  DEFAULT_REWARD_RULES,
  gradeLedger,
  gradeMessages,
  isFinal,
  postedGrades,
  rewardPlan,
  type RewardRules,
  type TrackRecord,
} from "./grading.js";
import type { TopicWriter, TopicReader } from "./io.js";
import { agentAccounts, buildDirectory, type AgentIdentity } from "./registry.js";
import { dueResolutions, snapshotKalshi, type ResolverDeps } from "./resolution.js";
import type { ChainEntry, DataStore } from "./store.js";

/** Unpaid roles (baseline, trader) name the system program as payee: nothing is ever sent there. */
const NO_PAYEE = "11111111111111111111111111111111";

/** Pays graded agents. The operator pays in test USDC on devnet; a relay records each payout on the topic log. */
export interface PayoutRelay {
  relay(
    grades: { topicId: string; seq: number; grade: GradeMessage; payee: string }[],
  ): Promise<PayoutMessage[]>;
}

export interface DominoDeps extends Omit<ResolverDeps, "store"> {
  config: Config;
  store: DataStore;
  topics: TopicWriter;
  reader: TopicReader;
  model?: ForecastModel;
  relay?: PayoutRelay;
  log?: (msg: string) => void;
}

export type Phase = "scheduled" | "forecasting" | "sealed" | "resolving" | "final" | "graded";

const nowSec = () => Math.floor(Date.now() / 1000);
/** How long one tick waits on a chain's resolve / reveal / grade / relay step before moving on. */
const STEP_TIMEOUT_MS = 90_000;
/** Abstentions that say nothing about the chain (the model was unavailable), so the round may run again. */
export const TRANSIENT = /\b(429|408|5\d\d|rate limit|timed? ?out|no reply|ECONN|fetch failed)/i;
const RETRY_ROUND_MIN = 5;

/**
 * The Domino operator: everything that moves a chain through its life.
 * Each method is idempotent, so the daemon can call them on every tick.
 */
export class Domino {
  private readonly commits: CommitStore;
  private readonly log: (msg: string) => void;
  /** Forecast rounds in flight (LLM rounds take minutes; they never block the tick). */
  private readonly forecasting = new Map<string, Promise<unknown>>();
  private readonly stepsInFlight = new Set<string>();
  /** Chains that are graded with every payout settled: skipped by the tick. */
  private readonly done = new Set<string>();

  constructor(private readonly d: DominoDeps) {
    this.commits = new CommitStore(d.store.commitsDir());
    this.log = d.log ?? (() => {});
  }

  private get registryTopic(): string {
    const t = this.d.config.env.DOMINO_REGISTRY_TOPIC;
    if (!t) throw new Error("set DOMINO_REGISTRY_TOPIC (create one with `domino registry:create`)");
    return t;
  }

  /** Signer for an agent id: specialists from the keys file, the baseline from the operator unless overridden. */
  signerFor(agentId: string): Signer | undefined {
    const k = this.d.config.agents[agentId];
    if (k) return { accountId: k.accountId, privateKey: k.privateKey };
    if (agentId === BASELINE_AGENT_ID) return this.d.config.operator;
    if (agentId === "trader") return this.d.config.trader;
    return undefined;
  }

  // ---------------------------------------------------------------- registry

  async createRegistry(): Promise<string> {
    return this.d.topics.createTopic("domino:agents");
  }

  /** Agent ids the operator runs, pinned to their accounts (the baseline to the operator). */
  reservedIds(): Record<string, string> {
    const out: Record<string, string> = { [BASELINE_AGENT_ID]: this.d.config.operator.accountId };
    if (this.d.config.trader) out.trader = this.d.config.trader.accountId;
    for (const [id, k] of Object.entries(this.d.config.agents)) out[id] = k.accountId;
    return out;
  }

  /** Agents whose grades are paid: the operator's allowlisted specialists (the vault's payees). */
  isPayable(agentId: string): boolean {
    return agentId !== BASELINE_AGENT_ID && agentId !== "critic" && this.d.config.agents[agentId] !== undefined;
  }

  async directory(): Promise<Map<string, AgentIdentity>> {
    return buildDirectory(await this.d.reader.read(this.registryTopic), this.reservedIds());
  }

  /** Self-register every configured agent that is not in the directory yet. */
  async registerAgents(): Promise<string[]> {
    const dir = await this.directory();
    const done: string[] = [];
    const entries: [string, AgentMessage][] = Object.entries(this.d.config.agents).map(([agentId, k]) => {
      const profile = SPECIALISTS.find((p) => p.id === agentId);
      return [
        agentId,
        {
          type: "agent",
          agentId,
          accountId: k.accountId,
          payee: k.payee,
          name: k.name ?? profile?.name ?? agentId,
          role: agentId === "critic" ? "critic" : "specialist",
          model: k.model,
        },
      ];
    });
    if (!this.d.config.agents[BASELINE_AGENT_ID]) {
      entries.push([
        BASELINE_AGENT_ID,
        {
          type: "agent",
          agentId: BASELINE_AGENT_ID,
          accountId: this.d.config.operator.accountId,
          payee: NO_PAYEE,
          name: "Baseline",
          role: "baseline",
        },
      ]);
    }
    const trader = this.d.config.trader;
    if (trader) {
      entries.push([
        "trader",
        { type: "agent", agentId: "trader", accountId: trader.accountId, payee: NO_PAYEE, name: "Trader", role: "trader" },
      ]);
    }
    for (const [agentId, msg] of entries) {
      if (dir.has(agentId)) continue;
      await this.d.topics.submit(this.signerFor(agentId)!, this.registryTopic, msg);
      done.push(agentId);
      this.log(`registered agent ${agentId} (${msg.accountId})`);
    }
    return done;
  }

  // ------------------------------------------------------------------ chains

  async registerChain(input: unknown): Promise<ChainEntry> {
    const spec = parseChainSpec(input);
    // A judgment event needs the news oracle's policy (who counts, how many independent sources); without one it could never be settled.
    const judgment = spec.nodes.find((n) => n.source.kind === "judgment" && !n.source.news);
    if (judgment) throw new Error(`node ${judgment.id} is a judgment node without a news policy, so it could never be settled`);
    if (await this.d.store.chain(spec.id)) throw new Error(`chain ${spec.id} already registered`);
    if (Date.parse(spec.commitDeadline) <= Date.now()) throw new Error(`commit deadline ${spec.commitDeadline} has passed`);
    const topicId = await this.d.topics.createTopic(`domino:${spec.id}`);
    const reg = makeRegister(spec);
    const { sequenceNumber } = await this.d.topics.submit(this.d.config.operator, topicId, reg);
    const entry: ChainEntry = {
      chainId: spec.id,
      topicId,
      specHash: reg.specHash,
      registerSeq: sequenceNumber,
      registeredAt: new Date().toISOString(),
      spec,
    };
    await this.d.store.addChain(entry);
    this.log(`registered chain ${spec.id} on topic ${topicId}`);
    return entry;
  }

  async ledger(chainId: string): Promise<{ entry: ChainEntry; records: TopicRecord[]; ledger: ChainLedger }> {
    const entry = await this.d.store.chain(chainId);
    if (!entry) throw new Error(`unknown chain ${chainId}`);
    const [records, dir] = await Promise.all([this.d.reader.read(entry.topicId), this.directory()]);
    const opts = {
      resolverAccountId: this.d.config.resolver.accountId,
      agentAccounts: agentAccounts(dir),
      // Only the operator's own register message defines the chain (no front-running the spec).
      registrarAccountId: this.d.config.operator.accountId,
      registerSeq: entry.registerSeq,
      specHash: entry.specHash,
    };
    let ledger: ChainLedger;
    try {
      ledger = buildLedger(records, opts);
    } catch (e) {
      // The sequence number counts memos, so a read that saw one more or one fewer shifts it. The operator's
      // signature and the stored spec hash still pin the register message, so match on those alone.
      const regs = records.filter((r) => r.message.type === "register").map((r) => `${r.sequenceNumber}:${r.payer.slice(0, 6)}`);
      this.log(`[${chainId}] register not at seq ${entry.registerSeq} (${records.length} records, registers ${regs.join(",") || "none"}); matching by spec hash`);
      ledger = buildLedger(records, { ...opts, registerSeq: undefined });
    }
    return { entry, records, ledger };
  }

  phase(spec: ChainSpec, ledger?: ChainLedger, graded = false, now = Date.now()): Phase {
    if (graded) return "graded";
    if (ledger && isFinal(ledger)) return "final";
    const deadline = Date.parse(spec.commitDeadline);
    if (now >= deadline) return "resolving";
    if (now >= deadline - this.d.config.env.FORECAST_LEAD_MIN * 60_000) return "forecasting";
    return "scheduled";
  }

  // --------------------------------------------------------------- forecast

  /** Run the agents' round, seal every forecast, and commit each from the agent's own account. */
  async forecast(chainId: string, opts: RoundOptions = {}): Promise<RoundResult> {
    if (!this.d.model) throw new Error("no forecast model configured (set ANTHROPIC credentials)");
    const entry = await this.d.store.chain(chainId);
    if (!entry) throw new Error(`unknown chain ${chainId}`);
    if (Date.parse(entry.spec.commitDeadline) <= Date.now()) throw new Error("commit deadline has passed");

    let round = await this.d.store.round(chainId);
    // A round where every agent abstained for a passing reason (rate limit, timeout) is run again
    // while there is still time before the deadline, at most every RETRY_ROUND_MIN minutes.
    if (round && round.agents.length > 0 && round.agents.every((a) => a.abstained && TRANSIENT.test(a.abstained))) {
      const since = Date.now() - Date.parse(round.finishedAt ?? round.startedAt);
      const left = Date.parse(entry.spec.commitDeadline) - Date.now();
      if (since >= RETRY_ROUND_MIN * 60_000 && left >= 20 * 60_000) {
        this.log(`[${chainId}] every agent abstained (${round.agents[0]!.abstained}); running the round again`);
        round = undefined;
      }
    }
    if (!round) {
      const evidence = await gatherEvidence(entry.spec, { pyth: this.d.pyth, kalshi: this.d.kalshi });
      const profiles = SPECIALISTS.filter((p) => this.signerFor(p.id));
      this.log(`[${chainId}] forecasting with ${profiles.length} agents`);
      if (profiles.length === 0) throw new Error("no specialist agents have keys configured");
      round = await runRound(entry.spec, evidence, this.d.model, {
        skipResearch: this.d.config.env.DOMINO_SKIP_RESEARCH === "1",
        ...opts,
        profiles,
        onEvent: (e) => this.log(`[${chainId}] ${e.agentId}: ${e.stage}${e.detail ? ` (${e.detail})` : ""}`),
      });
      await this.d.store.saveRound(round);
    }

    const toCommit: ChainForecast[] = [
      round.baseline,
      ...round.agents.filter((a) => a.forecast && !a.abstained).map((a) => a.forecast!),
    ];
    for (const f of toCommit) {
      const signer = this.signerFor(f.agentId);
      if (!signer) continue;
      const sealed = await this.commits.seal(f);
      if (sealed.commitSeq !== undefined) continue;
      const { sequenceNumber } = await this.d.topics.submit(signer, entry.topicId, sealed.commit);
      await this.commits.save({ ...sealed, commitSeq: sequenceNumber, commitTopic: entry.topicId });
      this.log(`[${chainId}] ${f.agentId} committed at seq ${sequenceNumber}`);
    }
    return round;
  }

  /** Statistical-baseline-only commit (no LLM), e.g. for hourly chains or when no model is configured. */
  async commitBaseline(chainId: string): Promise<void> {
    const entry = await this.d.store.chain(chainId);
    if (!entry) throw new Error(`unknown chain ${chainId}`);
    const evidence = await gatherEvidence(entry.spec, { pyth: this.d.pyth, kalshi: this.d.kalshi });
    const sealed = await this.commits.seal(baselineForecast(entry.spec, evidence));
    if (sealed.commitSeq !== undefined) return;
    const { sequenceNumber } = await this.d.topics.submit(this.signerFor(BASELINE_AGENT_ID)!, entry.topicId, sealed.commit);
    await this.commits.save({ ...sealed, commitSeq: sequenceNumber, commitTopic: entry.topicId });
  }

  // ----------------------------------------------------------------- reveal

  /**
   * After the deadline, reveal every sealed forecast that is not yet revealed on the topic.
   * A reveal that the topic shows was lost (the mirror is past its sequence number and the
   * ledger still has no forecast) is posted again.
   */
  async reveal(chainId: string): Promise<string[]> {
    const { entry, records, ledger } = await this.ledger(chainId);
    if (Date.now() < Date.parse(entry.spec.commitDeadline)) return [];
    const tip = records.at(-1)?.sequenceNumber ?? 0;
    const revealed: string[] = [];
    for (const sealed of await this.commits.list(chainId)) {
      const onTopic = ledger.agents.find((a) => a.agentId === sealed.agentId);
      if (!onTopic || onTopic.forecast) continue;
      // posted but the mirror has not caught up yet (0: posted while the RPC was too busy to say where)
      if (sealed.revealSeq !== undefined && (sealed.revealSeq === 0 || tip < sealed.revealSeq)) continue;
      const signer = this.signerFor(sealed.agentId);
      if (!signer) continue;
      const { sequenceNumber } = await this.d.topics.submit(signer, entry.topicId, this.commits.reveal(sealed));
      await this.commits.save({ ...sealed, revealSeq: sequenceNumber });
      revealed.push(sealed.agentId);
      this.log(`[${chainId}] ${sealed.agentId} revealed at seq ${sequenceNumber}`);
    }
    return revealed;
  }

  // ---------------------------------------------------------------- resolve

  async resolve(chainId: string, now = nowSec()): Promise<number> {
    const { entry, ledger } = await this.ledger(chainId);
    const deps: ResolverDeps = { pyth: this.d.pyth, kalshi: this.d.kalshi, bls: this.d.bls, store: this.d.store, priceDelaySec: this.d.priceDelaySec, news: this.d.news };
    await snapshotKalshi(entry.spec, deps, now);
    const seen = new Set([...Object.keys(ledger.outcomes), ...ledger.unresolved.map((u) => u.nodeId)]);
    const msgs = await dueResolutions(entry.spec, seen, deps, now);
    for (const m of msgs) {
      const { sequenceNumber } = await this.d.topics.submit(this.d.config.resolver, entry.topicId, m);
      this.log(`[${chainId}] ${m.nodeId}: ${m.resolution.status} at seq ${sequenceNumber}`);
    }
    return msgs.length;
  }

  // ------------------------------------------------------------------ grade

  private rewardRules(): RewardRules {
    return {
      minLinks: this.d.config.env.REWARD_MIN_LINKS ?? DEFAULT_REWARD_RULES.minLinks,
      priorLinks: this.d.config.env.REWARD_PRIOR_LINKS ?? DEFAULT_REWARD_RULES.priorLinks,
    };
  }

  /**
   * Cumulative track record per agent from grades already posted on earlier chains (by commit
   * deadline). Read from the topic log, so anyone can recompute the weights in a grade message.
   */
  async trackRecords(before: ChainEntry): Promise<Map<string, TrackRecord>> {
    const out = new Map<string, TrackRecord>();
    const deadline = Date.parse(before.spec.commitDeadline);
    for (const e of await this.d.store.chains()) {
      if (e.chainId === before.chainId || Date.parse(e.spec.commitDeadline) > deadline) continue;
      const plan = await this.d.store.gradePlan(e.chainId);
      const grades = plan
        ? plan.grades.map((g) => g.message)
        : postedGrades(await this.d.reader.read(e.topicId), this.d.config.grader.accountId).map((g) => g.grade);
      for (const g of grades) {
        const t = out.get(g.agentId) ?? { links: 0, skill: 0 };
        out.set(g.agentId, { links: t.links + g.links.length, skill: t.skill + g.links.reduce((s, l) => s + l.skill, 0) });
      }
    }
    return out;
  }

  /**
   * Once every node is final, post one grade per committed agent (idempotent).
   * The grades and the reward split are computed once and saved before anything is posted, so
   * a crash or a late reveal can never change the split or push the total past the pool.
   */
  async grade(chainId: string): Promise<GradeMessage[]> {
    const { entry, records, ledger } = await this.ledger(chainId);
    if (!isFinal(ledger)) return [];
    let plan = await this.d.store.gradePlan(chainId);
    if (!plan) {
      const { grades } = gradeLedger(ledger, BASELINE_AGENT_ID);
      const rewards = rewardPlan(grades, BigInt(this.d.config.env.CHAIN_REWARD_UNITS), {
        prior: await this.trackRecords(entry),
        eligible: (id) => this.isPayable(id),
        rules: this.rewardRules(),
      });
      plan = { chainId, createdAt: new Date().toISOString(), grades: gradeMessages(ledger, grades, rewards).map((message) => ({ message })) };
      await this.d.store.saveGradePlan(plan);
    }
    const onTopic = new Set(postedGrades(records, this.d.config.grader.accountId).map((g) => g.grade.agentId));
    const posted: GradeMessage[] = [];
    for (const g of plan.grades) {
      // Skip what the topic shows, and what this operator already submitted (mirror lag).
      if (onTopic.has(g.message.agentId) || g.seq !== undefined) continue;
      const { sequenceNumber } = await this.d.topics.submit(this.d.config.grader, entry.topicId, g.message);
      g.seq = sequenceNumber;
      await this.d.store.saveGradePlan(plan);
      posted.push(g.message);
      this.log(
        `[${chainId}] graded ${g.message.agentId}: skill ${g.message.links.reduce((s, l) => s + l.skill, 0).toFixed(3)}, reward ${g.message.rewardUnits} at seq ${sequenceNumber}`,
      );
    }
    return posted;
  }

  // ------------------------------------------------------------------ relay

  /** Send positive-reward grades to the treasury and echo its status back to the topic log. */
  async relay(chainId: string): Promise<PayoutMessage[]> {
    if (!this.d.relay) return [];
    const { entry, records } = await this.ledger(chainId);
    const dir = await this.directory();
    const echoed = new Set(
      records
        .filter((r) => r.message.type === "payout" && r.payer === this.d.config.grader.accountId)
        .map((r) => `${(r.message as PayoutMessage).gradeSeq}:${(r.message as PayoutMessage).status}`),
    );
    const grades = postedGrades(records, this.d.config.grader.accountId)
      .filter((g) => BigInt(g.grade.rewardUnits) > 0n && dir.get(g.grade.agentId))
      .map((g) => ({ topicId: entry.topicId, seq: g.seq, grade: g.grade, payee: dir.get(g.grade.agentId)!.payee }));
    if (grades.length === 0) {
      if ((await this.d.store.gradePlan(chainId))?.grades.every((g) => g.seq !== undefined)) this.done.add(chainId);
      return [];
    }
    const terminal = (seq: number) => ["executed", "rejected", "cancelled"].some((st) => echoed.has(`${seq}:${st}`));
    const open = grades.filter((g) => !terminal(g.seq));
    if (open.length === 0) {
      this.done.add(chainId);
      return [];
    }
    const statuses = await this.d.relay.relay(open);
    const fresh = statuses.filter((p) => !echoed.has(`${p.gradeSeq}:${p.status}`));
    for (const p of fresh) {
      await this.d.topics.submit(this.d.config.grader, entry.topicId, p);
      this.log(`[${chainId}] payout ${p.agentId} grade #${p.gradeSeq}: ${p.status}${p.txSig ? ` ${p.txSig}` : ""}`);
    }
    return fresh;
  }

  // ---------------------------------------------------------------- actions

  /** Log something an agent did for a user to the chain's topic (operator-paid). */
  async postAction(chainId: string, msg: ActionMessage): Promise<number> {
    const entry = await this.d.store.chain(chainId);
    if (!entry) throw new Error(`unknown chain ${chainId}`);
    const { sequenceNumber } = await this.d.topics.submit(this.d.config.operator, entry.topicId, msg);
    this.log(`[${chainId}] agent action ${msg.tool} for ${msg.user} at seq ${sequenceNumber}`);
    return sequenceNumber;
  }

  // ------------------------------------------------------------------- tick

  /**
   * One scheduler pass over every chain. Errors in one chain or step never stop the others.
   * Forecast rounds run in the background (one per chain) so a slow LLM round never delays
   * resolutions or Kalshi boundary snapshots on other chains. Resolution (which takes the
   * snapshots) runs before reveal, and finished chains are skipped.
   */
  async tick(): Promise<void> {
    const chains = await this.d.store.chains();
    const lead = this.d.config.env.FORECAST_LEAD_MIN * 60_000;
    // Start due forecasts first, so a slow step on an older chain never keeps a new chain waiting.
    for (const entry of chains) {
      const id = entry.chainId;
      const deadline = Date.parse(entry.spec.commitDeadline);
      if (Date.now() < deadline && Date.now() >= deadline - lead && !this.forecasting.has(id)) {
        const job = (this.d.model ? this.forecast(id) : this.commitBaseline(id))
          .catch((e: Error) => this.log(`[${id}] forecast error: ${e.message}`))
          .finally(() => this.forecasting.delete(id));
        this.forecasting.set(id, job);
      }
    }
    for (const entry of chains) {
      const id = entry.chainId;
      if (this.done.has(id)) continue;
      if (Date.now() < Date.parse(entry.spec.commitDeadline)) continue;
      for (const [step, run] of [
        ["resolve", () => this.resolve(id)],
        ["reveal", () => this.reveal(id)],
        ["grade", () => this.grade(id)],
        ["relay", () => this.relay(id)],
      ] as const) {
        try {
          // A step that hangs (an RPC or mirror-node read that never answers) must not stop the loop.
          // A step still running from an earlier pass is not started again (no double posts).
          const key = `${id}:${step}`;
          if (this.stepsInFlight.has(key)) continue;
          const job = run().finally(() => this.stepsInFlight.delete(key));
          this.stepsInFlight.add(key);
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            job,
            new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`still running after ${STEP_TIMEOUT_MS / 1000}s; moving on`)), STEP_TIMEOUT_MS))),
          ]).finally(() => clearTimeout(timer));
        } catch (e) {
          this.log(`[${id}] ${step} error: ${(e as Error).message}`);
        }
      }
      if (!this.d.relay && (await this.d.store.gradePlan(id))?.grades.every((g) => g.seq !== undefined)) this.done.add(id);
    }
  }

  /** Wait for background forecast rounds (tests and the sim's backfill). */
  async settle(): Promise<void> {
    await Promise.all([...this.forecasting.values()]);
  }
}
