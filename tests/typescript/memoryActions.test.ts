import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { genomeLength, layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { DEFAULT_CONFIG } from "../../src/typescript/src/sim/config.ts";
import { OUTPUT_SIZE } from "../../src/typescript/src/sim/sensors.ts";
import { BLANK_ENV, castFor, envConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import type { EnvSpec, Learner } from "../../src/typescript/src/sim/rl/env.ts";
import { Mlp } from "../../src/typescript/src/sim/rl/mlp.ts";
import { playRollout, policyActions } from "../../src/typescript/src/sim/rl/rollout.ts";
import { playCrowd } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import type { CrowdWorld } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import { runSelfPlay } from "../../src/typescript/src/selfPlay.ts";
import type { RoundLog, SelfPlayOptions } from "../../src/typescript/src/selfPlay.ts";
import { testRng } from "./helpers.ts";

// --memory-actions: the memory targets are sampled actions the engine's memory update takes, with their log-prob, so PPO trains those rows.
const env: EnvSpec = { ...BLANK_ENV, id: "mem-test", size: [360, 360], food: 10, poison: 4, seconds: 6, learnerEnergy: 60, rivals: [{ species: 0, count: 3, source: "self", energy: 60 }], reward: { survive: 1 / 60 } };
const plan = { ...randomLearner(env, 3).plan, memoryShort: 1, memoryLong: 2 };
const sizes = layerSizes(envConfig(env, 1), plan);
const rng = testRng(7);
const learner: Learner = { plan, genome: randomGenome(sizes, rng) };
const theta = Float32Array.from(learner.genome);
const critic = randomGenome([sizes[0]! + 1, 16, 1], rng);
const A = policyActions(sizes, true);
const logStd = Float64Array.from({ length: A }, (_, a) => -0.5 - 0.1 * a);
const LOG_2PI = Math.log(2 * Math.PI);
const memory = plan.memoryShort + plan.memoryLong;
const memAt = sizes[0]! - memory; // input index of the first memory unit

function world(seed: number, wasm: boolean): CrowdWorld {
  const config = envConfig(env, seed);
  config.eco.wasm = wasm;
  const cast = castFor(env, config, learner, seed, null, {});
  return { config, cast, seconds: env.seconds, groups: [{ name: "main", count: 2, policy: 0 }, { name: "frozen", count: cast.length - 2, policy: null }] };
}

describe("memory actions", () => {
  it("count every output as an action only when on", () => {
    expect(A).toBe(OUTPUT_SIZE + memory);
    expect(policyActions(sizes, false)).toBe(OUTPUT_SIZE);
    expect(policyActions(sizes, undefined)).toBe(OUTPUT_SIZE);
  });

  it.each([true, false])("crowd rollouts log the Gaussian log-prob of every action and the engine's memory follows the sampled targets (wasm %s)", (wasm) => {
    const out = playCrowd(world(5, wasm), { noiseSeed: 9, policies: [{ theta, critic, logStd, criticHidden: 16 }], repeat: 3, gamma: 0.9997, lambda: 0.995, everyTick: false });
    const net = new Mlp(sizes, A);
    const stride = sizes[0]! + 1;
    const { shortRate, longRate } = DEFAULT_CONFIG.brain;
    let moved = 0;
    for (const r of out.rollouts[0]!) {
      const n = r.logp.length;
      expect(r.z.length).toBe(n * A);
      for (let k = 0; k < n; k++) {
        const u = net.forward(theta, r.obs, k * stride);
        let lp = 0;
        for (let a = 0; a < A; a++) {
          const eps = (r.z[k * A + a]! - u[a]!) / Math.exp(logStd[a]!);
          lp += -0.5 * eps * eps - logStd[a]! - 0.5 * LOG_2PI;
        }
        expect(lp).toBeCloseTo(r.logp[k]!, 9);
        if (k + 1 >= n) continue;
        // The action is held for 3 ticks, so each unit relaxes 3 times toward tanh of its sampled target: m' = m + (1 - (1 - rate)^3) (tanh z - m).
        for (let i = 0; i < memory; i++) {
          const rate = i < plan.memoryShort ? shortRate : longRate;
          const m = r.obs[k * stride + memAt + i]!;
          const target = Math.tanh(r.z[k * A + OUTPUT_SIZE + i]!);
          expect(r.obs[(k + 1) * stride + memAt + i]).toBeCloseTo(m + (1 - (1 - rate) ** 3) * (target - m), 5);
          if (Math.abs(target - Math.tanh(u[OUTPUT_SIZE + i]!)) > 0.05) moved++;
        }
      }
    }
    expect(moved).toBeGreaterThan(10); // the targets are noisy, not the mean
  });

  it("single-env rollouts take as many actions as the log-std has", () => {
    const task = { env: 0, seed: 3, noiseSeed: 4, theta, critic, logStd, repeat: 3, everyTick: true, gamma: 0.995, lambda: 0.95, criticHidden: 16 };
    const r = playRollout(env, plan, task, null, {});
    expect(r.z.length).toBe(r.logp.length * A);
    expect(() => playRollout(env, plan, { ...task, logStd: Float64Array.of(-1, -1, -1) }, null, {})).toThrow(/log-std/);
  });
});

const tiny: Partial<SelfPlayOptions> = { rounds: 2, worlds: 2, regimes: ["plains"], crowd: 6, seconds: 6, founders: "oracle,rammer", snapshotEvery: 1, sampleCap: 0, quiet: true };
const core = (l: RoundLog): Omit<RoundLog, "cpu" | "wall" | "learnSec" | "playSec" | "evalSec"> => { const { cpu: _c, wall: _w, learnSec: _l, playSec: _p, evalSec: _e, ...rest } = l; return rest; };
const dir = mkdtempSync(join(tmpdir(), "memact-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Genome indices of the output layer's memory-target rows (weights and biases).
function memoryRows(l: Learner): number[] {
  const s = layerSizes(envConfig(env, 1), l.plan);
  const nIn = s[s.length - 2]!;
  const nOut = s[s.length - 1]!;
  const at = genomeLength(s) - (nIn + 1) * nOut;
  const idx: number[] = [];
  for (let j = OUTPUT_SIZE; j < nOut; j++) {
    for (let i = 0; i < nIn; i++) idx.push(at + j * nIn + i);
    idx.push(at + nIn * nOut + j);
  }
  return idx;
}

describe("selfPlay --memory-actions", () => {
  it("trains the memory-target rows only when on, deterministically, with one log-std per action", async () => {
    const start = (await runSelfPlay({ ...tiny, rounds: 0 })).learner;
    const off = await runSelfPlay(tiny);
    const on = await runSelfPlay({ ...tiny, memoryActions: true });
    const again = await runSelfPlay({ ...tiny, memoryActions: true });
    const rows = memoryRows(start);
    expect(rows.length).toBeGreaterThan(0);
    expect(on.learner.genome.length).toBe(start.genome.length); // the genome layout is unchanged
    expect(rows.map((i) => off.learner.genome[i])).toEqual(rows.map((i) => start.genome[i]));
    expect(rows.filter((i) => on.learner.genome[i] !== start.genome[i]).length).toBeGreaterThan(rows.length / 2);
    expect(Array.from(again.learner.genome)).toEqual(Array.from(on.learner.genome));
    expect(on.logs.map(core)).toEqual(again.logs.map(core));
    expect(off.logs[0]!.logStd.length).toBe(OUTPUT_SIZE);
    expect(on.logs[0]!.logStd.length).toBe(OUTPUT_SIZE + start.plan.memoryShort + start.plan.memoryLong);
  }, 240_000);

  it("resumes to the same result, and a state saved off does not resume on", async () => {
    const whole = await runSelfPlay({ ...tiny, memoryActions: true });
    const state = join(dir, "on.json");
    await runSelfPlay({ ...tiny, memoryActions: true, state, chunk: 1e-9 });
    const second = await runSelfPlay({ ...tiny, memoryActions: true, state });
    expect(core(second.logs[0]!)).toEqual(core(whole.logs[1]!));
    expect(Array.from(second.learner.genome)).toEqual(Array.from(whole.learner.genome));
    const plain = join(dir, "off.json");
    await runSelfPlay({ ...tiny, state: plain, chunk: 1e-9 });
    await expect(runSelfPlay({ ...tiny, memoryActions: true, state: plain })).rejects.toThrow(/cannot resume/);
    await runSelfPlay({ ...tiny, memoryActions: false, state: plain }); // off is the default, so an old state resumes with it
  }, 240_000);
});
