import { createRng, deriveSeed } from "../rng.ts";
import type { EnvSpec } from "./env.ts";
import { FOUNDER_IDS, PREY } from "./envs.ts";
import type { Layout } from "./layouts.ts";
import { HELD_BASE } from "./trainer.ts";
import type { BatteryEnv } from "./transfer.ts";

// A procedural family of Founders-like envs (S/camp O3 P1) so that the Founders envs can stay a test: each draw has Live's rules, a random mix of
// 1 to 3 Live founders as rivals (4 to 18 bodies), a random size, food density, poison share, regrowth and layout (scattered with a random start,
// one patch, or islands). Env k of the family is a function of k alone, and its episodes use their own seed block.

export const VALIDATION_TAG = "validation";
export const VALIDATION_ENV_SEED = 0x7a11d; // the family's own stream, apart from every training, held-out and transfer seed
export const VALIDATION_SEED_BASE = HELD_BASE + 300_000; // episode seeds: clear of the held-out seeds (HELD_BASE + k, k < 50000) and TRANSFER_BASE + k (k < 150000)
export const VALIDATION_ENVS = 8;

export function foundersGen(k: number): EnvSpec {
  const rng = createRng(deriveSeed(VALIDATION_ENV_SEED, k));
  const pickInt = (lo: number, hi: number): number => lo + rng.int(hi - lo + 1);
  const w = 50 * pickInt(10, 24), h = 50 * pickInt(10, 24); // 500 to 1200
  const area = w * h;
  const food = Math.max(20, Math.round(area * rng.range(0.8e-4, 2e-4)));
  const poison = Math.round(food * [0, 0.2, 0.5, 1, 2][rng.int(5)]!);
  const short = Math.min(w, h);
  const kind = rng.int(3);
  const layout: Layout | undefined = kind === 1 ? { kind: "patch", radius: Math.round(short * rng.range(0.15, 0.3)) } : kind === 2 ? { kind: "islands", radius: pickInt(35, 60) } : undefined;
  const pool = [...FOUNDER_IDS];
  for (let i = pool.length - 1; i > 0; i--) { const j = rng.int(i + 1); [pool[i], pool[j]] = [pool[j]!, pool[i]!]; }
  const ids = pool.slice(0, pickInt(1, 3));
  const counts = ids.map(() => 1);
  for (let left = pickInt(4, 18) - ids.length; left > 0; left--) counts[rng.int(ids.length)]!++;
  return {
    id: `val-${k}`,
    name: `Validation ${k}`,
    description: "A generated Founders-like world.",
    size: [w, h],
    food,
    poison,
    foodRegrow: Math.round(rng.range(1, 2.5) * 10) / 10,
    seconds: 180,
    learnerEnergy: 120,
    world: "ecosystem",
    role: PREY,
    collisionDamage: true,
    poisonDamage: 50,
    killEnergy: 5,
    ...(layout ? { layout } : {}),
    rivals: ids.map((id, i) => ({ species: PREY, count: counts[i]!, source: `founder:${id}` as const })),
    reward: { survive: 1 },
    tags: ["forager", VALIDATION_TAG],
  };
}

export const validationEnvs = (count = VALIDATION_ENVS): BatteryEnv[] => Array.from({ length: count }, (_, k) => ({ env: foundersGen(k), group: "long" as const })); // group is unused for this scope
