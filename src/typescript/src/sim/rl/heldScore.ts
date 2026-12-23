import type { EnvSpec, Learner, Library } from "./env.ts";
import { ENVS } from "./envs.ts";
import { METRICS, TRANSFER_BASE, summarise, transferEpisode } from "./transfer.ts";
import { VALIDATION_SEED_BASE, validationEnvs } from "./validationEnvs.ts";
import type { BatteryEnv, GenomeResult, Metric, PerSeed } from "./transfer.ts";
import type { PoolEntry } from "../seedPool.ts";

// The held-out score of a creature during self-play and in t11Bench's Founders part: the learner alone against the Live founders in the
// envs tagged "founders", on transfer seeds no training world uses. Training reward and this score diverge, so runs show both.
// selfPlay --eval-every scores it on node threads, the Arena's Self-play tab in its worker; both read the result through foundersScores.

export const FOUNDERS_TAG = "founders";
export const EVAL_SEED_OFFSET = 10_000; // checks during training use transfer seeds from here on, t11Bench the first --seeds

export const foundersEnvs = (): BatteryEnv[] => ENVS.filter((e) => e.tags.includes(FOUNDERS_TAG)).map((env) => ({ env, group: "long" as const })); // group is unused for this scope

export interface HeldScore {
  survival: number; // share of the episode lived, mean over envs and seeds
  foodPerMin: number;
  poisonPerMin: number;
  se?: number; // standard error of survival over the check's seeds (each seed's value is the mean over envs)
  byEnv?: Record<string, number>; // survival per env id
}

const pick = (m: Record<Metric, number>): HeldScore => ({ survival: m.survival, foodPerMin: m.foodPerMin, poisonPerMin: m.poisonPerMin });

// Standard error of the mean over seeds of the per-seed mean over envs.
function survivalSe(g: GenomeResult, ids: readonly string[]): number {
  const n = g.envs[ids[0]!]?.survival.length ?? 0;
  if (n < 2) return NaN;
  const perSeed = Array.from({ length: n }, (_, s) => ids.reduce((a, id) => a + g.envs[id]!.survival[s]!, 0) / ids.length);
  const m = perSeed.reduce((a, b) => a + b, 0) / n;
  return Math.sqrt(perSeed.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1) / n);
}

// The founders envs as one scope: the mean over the envs, with the standard error of survival and survival per env (display only).
export function foundersScores(g: GenomeResult, envs: BatteryEnv[]): HeldScore {
  const s = summarise(g, Object.fromEntries(envs.map((e) => [e.env.id, e.group])));
  const ids = envs.map((e) => e.env.id);
  const se = survivalSe(g, ids);
  return { ...pick(s.all), ...(Number.isFinite(se) ? { se } : {}), byEnv: Object.fromEntries(ids.map((id) => [id, s.byEnv[id]!.survival])) };
}

export type EvalSet = "founders" | "validation"; // the Founders envs, or the generated family of validationEnvs.ts (on its own seed block)
export const EVAL_SETS: readonly EvalSet[] = ["founders", "validation"];
export const evalEnvs = (set: EvalSet): BatteryEnv[] => (set === "validation" ? validationEnvs() : foundersEnvs());
export const evalSeedBase = (set: EvalSet): number => (set === "validation" ? VALIDATION_SEED_BASE : TRANSFER_BASE);

// One held-out episode; its row of metrics is a pure function of it, so the episodes may play on any thread.
export interface HeldEpisode {
  learner: Learner;
  env: EnvSpec;
  seed: number;
}
export type MetricRow = Record<Metric, number>;

// The check's episodes, env by env.
export const heldEpisodes = (learner: Learner, seeds: number, offset = EVAL_SEED_OFFSET, set: EvalSet = "founders"): HeldEpisode[] =>
  evalEnvs(set).flatMap(({ env }) => Array.from({ length: seeds }, (_, k) => ({ learner, env, seed: evalSeedBase(set) + offset + k })));

// The score from the rows of heldEpisodes, in their order.
export function scoreOfRows(rows: readonly MetricRow[], seeds: number, set: EvalSet = "founders"): HeldScore {
  const envs = evalEnvs(set);
  const perSeed = (e: number): PerSeed => Object.fromEntries(METRICS.map((m) => [m, rows.slice(e * seeds, (e + 1) * seeds).map((r) => r[m])])) as PerSeed;
  return foundersScores({ name: "0", source: "", envs: Object.fromEntries(envs.map((e, i) => [e.env.id, perSeed(i)])) }, envs);
}

// On this thread. The result equals LeaguePool.episodes' and scoreEnvs' on the same seeds, whatever their thread count.
export function heldScore(learner: Learner, seeds: number, pool: readonly PoolEntry[] | null, library: Library, offset = EVAL_SEED_OFFSET, set: EvalSet = "founders"): HeldScore {
  return scoreOfRows(heldEpisodes(learner, seeds, offset, set).map((e) => transferEpisode(e.env, e.learner, e.seed, pool, library)), seeds, set);
}
