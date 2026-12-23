// Backprop RL (PPO) speed: CPU seconds per update in typical setups, plus a checksum of the weights.
// Usage: node src/rlBenchPpo.ts [--only small,big,lean,many,bigmany] [--iters 5] [--episodes 16] [--threads 0]
//   --threads 0 plays the episodes on this thread (CPU seconds); N > 0 uses N helper threads through BackpropTrainer (wall seconds).
import { fail, strictArgs } from "./cliArgs.ts";
import { layerSizes, randomGenome } from "./sim/brain.ts";
import { createRng } from "./sim/rng.ts";
import { layoutConfig } from "./sim/rl/env.ts";
import { envById } from "./sim/rl/envs.ts";
import { BackpropTrainer } from "./sim/rl/backpropTrainer.ts";
import { Ppo } from "./sim/rl/ppo.ts";
import { createNodeCriticRunner, createNodeRlPool } from "./worker/nodePool.ts";

const { values } = strictArgs({ options: { only: { type: "string" }, iters: { type: "string", default: "5" }, episodes: { type: "string", default: "16" }, threads: { type: "string", default: "0" } } });
const SMALL = { rayCount: 5, raySpread: (120 * Math.PI) / 180, rayLength: 180, hiddenLayers: [12], memoryShort: 2, memoryLong: 2 };
const BIG = { rayCount: 16, raySpread: Math.PI, rayLength: 250, hiddenLayers: [64, 64], memoryShort: 8, memoryLong: 8 };
const TEN = ["nibble", "corridor", "far-food", "patch", "minefield", "fence", "rooms", "islands", "sprint", "lean-times"];
const SETUPS = {
  small: { envs: ["nibble"], plan: SMALL },
  big: { envs: ["nibble"], plan: BIG },
  lean: { envs: ["lean-times"], plan: SMALL },
  many: { envs: TEN, plan: SMALL },
  bigmany: { envs: TEN, plan: BIG },
} as const;
const only = values.only ? values.only.split(",") : Object.keys(SETUPS);
for (const name of only) if (!Object.hasOwn(SETUPS, name)) fail(`unknown --only id "${name}", valid: ${Object.keys(SETUPS).join(", ")}`);
const checksum = (t: Float32Array): string => {
  let h = 0;
  for (let i = 0; i < t.length; i++) h = (h * 31 + Math.round(t[i]! * 1e6)) | 0;
  return (h >>> 0).toString(16);
};
for (const name of only) {
  const s = SETUPS[name as keyof typeof SETUPS];
  const envs = s.envs.map((id) => envById(id)!);
  const genome = randomGenome(layerSizes(layoutConfig("ecosystem"), s.plan), createRng(7));
  const sizes = layerSizes(layoutConfig(envs[0]!.world), s.plan);
  const threads = Number(values.threads);
  const iters = Number(values.iters);
  const options = { lr: 0.003, episodes: Number(values.episodes) };
  let per: number;
  let theta: Float32Array;
  if (threads === 0) {
    const ppo = new Ppo(envs, { plan: s.plan, genome }, sizes, options, 1, null, null);
    ppo.step();
    const t0 = process.cpuUsage();
    for (let i = 0; i < iters; i++) ppo.step();
    const u = process.cpuUsage(t0);
    per = (u.user + u.system) / 1e6 / iters;
    theta = ppo.theta;
  } else {
    const pool = createNodeRlPool({ envs, plan: s.plan, pool: null, library: {} }, threads);
    const critic = createNodeCriticRunner(threads);
    const trainer = new BackpropTrainer({ plan: s.plan, genome }, envs, options, pool, 1, null, null, critic);
    await trainer.step();
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) await trainer.step();
    per = (performance.now() - t0) / 1000 / iters;
    theta = trainer.theta;
    pool.close();
    critic?.close();
  }
  console.log(`${name.padEnd(8)} ${threads === 0 ? "cpu" : "wall"} s/iter ${per.toFixed(3)}  eps/s ${(Number(values.episodes) / per).toFixed(1)}  checksum ${checksum(theta)}`);
}
