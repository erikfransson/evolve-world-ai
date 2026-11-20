import type { EnvSpec, Learner, Library } from "./env.ts";
import { ENVS } from "./envs.ts";
import { mean, transferEpisode, transferSeeds } from "./transfer.ts";
import type { PoolEntry } from "../seedPool.ts";

// The self-play tab's held-out score: the learner alone against the Live founders in the "founders" envs on fixed seeds that no
// training world uses, the same measure t11Bench reports as the Founders envs. Training reward and this score diverge, so the tab shows both.

export const HELD_ENV_TAG = "founders";
export const foundersEnvs = (): EnvSpec[] => ENVS.filter((e) => e.tags.includes(HELD_ENV_TAG));

export interface HeldScore {
  survival: number; // share of the episode lived, mean over envs and seeds
  foodPerMin: number;
  poisonPerMin: number;
}

export function heldScore(learner: Learner, seeds: number, pool: readonly PoolEntry[] | null, library: Library, envs: readonly EnvSpec[] = foundersEnvs()): HeldScore {
  const rows = envs.flatMap((env) => transferSeeds(seeds).map((seed) => transferEpisode(env, learner, seed, pool, library)));
  return { survival: mean(rows.map((r) => r.survival)), foodPerMin: mean(rows.map((r) => r.foodPerMin)), poisonPerMin: mean(rows.map((r) => r.poisonPerMin)) };
}
