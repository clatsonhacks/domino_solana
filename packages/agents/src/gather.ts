import type { ChainSpec, PricePoint } from "@domino/core";
import type { KalshiClient, PriceSource } from "@domino/oracle";
import { buildEvidence, gridStep, type EvidencePack, type Series } from "./evidence.js";

export interface GatherOptions {
  pyth: PriceSource;
  kalshi?: KalshiClient;
  /** How far back to sample, in hours. Capped by maxSamples * step. */
  lookbackHours?: number;
  /** Upper bound on the number of Hermes requests per chain. */
  maxSamples?: number;
  now?: Date;
}

/** Fetch live prints, sampled history and market odds, then build the evidence pack. */
export async function gatherEvidence(spec: ChainSpec, opts: GatherOptions): Promise<EvidencePack> {
  const now = opts.now ?? new Date();
  const stepSec = gridStep(spec);
  const maxSamples = opts.maxSamples ?? 240;
  const lookbackSec = Math.min((opts.lookbackHours ?? 24 * 10) * 3600, maxSamples * stepSec);
  const nowSec = Math.floor(now.getTime() / 1000);
  const toSec = Math.floor(nowSec / stepSec) * stepSec;
  const fromSec = toSec - lookbackSec;

  const feeds = [
    ...new Set(
      spec.nodes.flatMap((n) => (n.source.kind === "pyth_move" ? [n.source.feedId.toLowerCase()] : [])),
    ),
  ];

  const series: Series = {};
  const latest: Record<string, PricePoint> = {};
  if (feeds.length > 0) {
    const hist = await opts.pyth.history(feeds, fromSec, toSec, stepSec);
    for (const [feed, prints] of Object.entries(hist)) {
      series[feed.toLowerCase()] = prints.map((p) => ({ price: p.price, conf: p.conf, publishTime: p.publishTime }));
    }
    try {
      for (const p of await opts.pyth.latest(feeds)) {
        latest[p.feedId.toLowerCase()] = { price: p.price, conf: p.conf, publishTime: p.publishTime };
      }
    } catch {
      /* latest is optional context; history already carries recent prints */
    }
  }

  const impliedProbabilities: Record<string, number> = {};
  if (opts.kalshi) {
    for (const n of spec.nodes) {
      if (n.source.kind !== "kalshi_shift") continue;
      try {
        impliedProbabilities[n.id] = await opts.kalshi.impliedProbability(n.source.marketTicker);
      } catch {
        /* unknown or closed market: forecasters see no implied probability */
      }
    }
  }

  return buildEvidence(spec, { series, stepSec, latest, impliedProbabilities, now });
}
