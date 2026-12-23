// Scores learners on held-out envs over worker threads, for t11Bench, t11Panel and rlTransfer.

import type { Learner, Library } from "./sim/rl/env.ts";
import { METRICS, TRANSFER_BASE, mean, pairedDifference, summarise } from "./sim/rl/transfer.ts";
import type { BatteryEnv, Ci, GenomeResult, Metric, PerSeed } from "./sim/rl/transfer.ts";
import type { PoolEntry } from "./sim/seedPool.ts";
import { createLeaguePool } from "./worker/nodePool.ts";

export const MEASURES = ["survival", "foodPerMin", "poisonPerMin"] as const satisfies readonly Metric[];
export type Measure = (typeof MEASURES)[number];
export type Scores = Record<Measure, number>;
export type Transfer = Record<string, Scores>; // scope -> measures; scopes all, bigger, small, long

// Every (learner, env, seed) episode on seeds from seedBase on, spread over `threads` threads. Results are independent of the thread count.
export async function scoreEnvs(learners: Learner[], envs: BatteryEnv[], count: number, threads: number, pool: PoolEntry[] | null = null, library: Library = {}, seedBase = TRANSFER_BASE): Promise<GenomeResult[]> {
  const episodes = learners.flatMap((learner) => envs.flatMap(({ env }) => Array.from({ length: count }, (_, s) => ({ learner, env, seed: seedBase + s }))));
  const league = createLeaguePool(threads);
  try {
    league.setAssets({ pool, library });
    const rows = await league.episodes(episodes);
    return learners.map((_, g) => ({
      name: String(g),
      source: "",
      envs: Object.fromEntries(
        envs.map((e, ei) => [e.env.id, Object.fromEntries(METRICS.map((m) => [m, Array.from({ length: count }, (_, s) => rows[(g * envs.length + ei) * count + s]![m])])) as PerSeed]),
      ),
    }));
  } finally {
    league.close();
  }
}

const pick = (m: Record<Metric, number>): Scores => ({ survival: m.survival, foodPerMin: m.foodPerMin, poisonPerMin: m.poisonPerMin });
const groupsOf = (envs: BatteryEnv[]): Record<string, string> => Object.fromEntries(envs.map((e) => [e.env.id, e.group]));

export function transferScores(g: GenomeResult, envs: BatteryEnv[]): Transfer {
  const s = summarise(g, groupsOf(envs));
  return { all: pick(s.all), ...Object.fromEntries(Object.entries(s.byGroup).map(([k, v]) => [k, pick(v)])) };
}

// Share of episodes in which the learner died without a single bite (starved on the way to food), per founders env and over all of them.
export function zeroFoodShares(g: GenomeResult, envs: BatteryEnv[]): Record<string, number> {
  return { all: summarise(g, groupsOf(envs)).all.zeroFood, ...Object.fromEntries(envs.map((e) => [e.env.id, mean(g.envs[e.env.id]!.zeroFood)])) };
}

export type PairedScores = Record<Measure, Ci>;
export function pairedTransfer(a: GenomeResult, b: GenomeResult, envs: BatteryEnv[]): Record<string, PairedScores> {
  const d = pairedDifference(a, b, groupsOf(envs));
  const pickCi = (m: Record<Metric, Ci>): PairedScores => Object.fromEntries(MEASURES.map((k) => [k, m[k]])) as PairedScores;
  return { all: pickCi(d.all), ...Object.fromEntries(Object.entries(d.byGroup).map(([k, v]) => [k, pickCi(v)])) };
}
