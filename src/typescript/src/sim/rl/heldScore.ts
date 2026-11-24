import type { Learner, Library } from "./env.ts";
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
}

const pick = (m: Record<Metric, number>): HeldScore => ({ survival: m.survival, foodPerMin: m.foodPerMin, poisonPerMin: m.poisonPerMin });

// The founders envs as one scope: the mean over the envs.
export const foundersScores = (g: GenomeResult, envs: BatteryEnv[]): HeldScore => pick(summarise(g, Object.fromEntries(envs.map((e) => [e.env.id, e.group]))).all);

export type EvalSet = "founders" | "validation"; // the Founders envs, or the generated family of validationEnvs.ts (on its own seed block)
export const EVAL_SETS: readonly EvalSet[] = ["founders", "validation"];
export const evalEnvs = (set: EvalSet): BatteryEnv[] => (set === "validation" ? validationEnvs() : foundersEnvs());
export const evalSeedBase = (set: EvalSet): number => (set === "validation" ? VALIDATION_SEED_BASE : TRANSFER_BASE);

// On this thread. The result equals scoreEnvs of t11Bench with the same seeds and offset, whatever its thread count.
export function heldScore(learner: Learner, seeds: number, pool: readonly PoolEntry[] | null, library: Library, offset = EVAL_SEED_OFFSET, set: EvalSet = "founders"): HeldScore {
  const envs = evalEnvs(set);
  const used = Array.from({ length: seeds }, (_, k) => evalSeedBase(set) + offset + k);
  const g: GenomeResult = {
    name: "0",
    source: "",
    envs: Object.fromEntries(
      envs.map((e) => {
        const rows = used.map((s) => transferEpisode(e.env, learner, s, pool, library));
        return [e.env.id, Object.fromEntries(METRICS.map((m) => [m, rows.map((r) => r[m])])) as PerSeed];
      }),
    ),
  };
  return foundersScores(g, envs);
}
