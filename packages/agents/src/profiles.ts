/**
 * Specialist forecasters. Every specialist forecasts the whole chain (a forecast must
 * cover every link to be scored), but each brings a different lens and research focus.
 * Agents are scored per link type, so a specialist's report card shows where its lens
 * actually helps.
 */
export interface AgentProfile {
  id: string;
  name: string;
  role: "specialist" | "critic";
  /** What this agent knows best; shapes research queries and reasoning. */
  focus: string;
  /** Link types (e.g. "fomc->us2y") this agent is expected to be strongest on. */
  strengths: string[];
}

export const SPECIALISTS: AgentProfile[] = [
  {
    id: "policy-hawk",
    name: "Policy",
    role: "specialist",
    focus:
      "Central-bank policy and macro data: FOMC statements, dot plots, press-conference tone, CPI/PCE/jobs surprises versus consensus, Fed-funds futures and Kalshi Fed markets.",
    strengths: ["policy", "release", "fed", "cpi"],
  },
  {
    id: "rates-desk",
    name: "Rates",
    role: "specialist",
    focus:
      "US Treasury curve dynamics: 2Y/10Y yield reactions to policy and data surprises, typical event-day ranges, positioning and term-premium moves.",
    strengths: ["us2y", "yield", "rates"],
  },
  {
    id: "fx-macro",
    name: "FX",
    role: "specialist",
    focus:
      "Dollar index (DXY) and major FX: rate-differential transmission, risk-on/off flows, session liquidity (Asia/London/NY) and how quickly yield moves pass into the dollar.",
    strengths: ["dxy", "fx"],
  },
  {
    id: "crypto-flow",
    name: "Crypto",
    role: "specialist",
    focus:
      "BTC and Solana (SOL) price action: correlation with the dollar and real yields, funding rates, ETF flows, weekend/overnight liquidity, beta of SOL to BTC.",
    strengths: ["btc", "sol", "crypto"],
  },
];

export const CRITIC: AgentProfile = {
  id: "critic",
  name: "Critic",
  role: "critic",
  focus:
    "Calibration and coherence: overconfidence versus base rates, links that claim a dependency without a mechanism, double counting, and stale or misread evidence.",
  strengths: [],
};
