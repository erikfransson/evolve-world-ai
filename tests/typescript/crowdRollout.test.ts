import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { BLANK_ENV, castFor, envConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import type { EnvSpec, Learner } from "../../src/typescript/src/sim/rl/env.ts";
import { playRollout } from "../../src/typescript/src/sim/rl/rollout.ts";
import { SURVIVAL_REWARD, playCrowd } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import type { CrowdGroup, CrowdTask, CrowdWorld } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import { buildWorld, configFor, draw } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";
import { loadLearners } from "../../src/typescript/src/learnerSpec.ts";
import { testRng } from "./helpers.ts";

const FOUNDERS = new URL("../../src/typescript/public/live-founders.json", import.meta.url).pathname;

// A small fixed env: low start energy so some bodies starve, stinging poison, bumps that kill. Rivals "self" mirror the learner's plan.
const env: EnvSpec = {
  ...BLANK_ENV, id: "crowd-test", size: [360, 360], food: 10, poison: 8, poisonDamage: 30, foodRegrow: 0.3, seconds: 20, learnerEnergy: 45, collisionDamage: true,
  rivals: [{ species: 0, count: 7, source: "self", energy: 45 }], reward: { survive: 1 / 60 },
};
const learner: Learner = randomLearner(env, 3);
const sizes = layerSizes(envConfig(env, 1), learner.plan);
const rng = testRng(11);
const critic = randomGenome([sizes[0]! + 1, 16, 1], rng);
const theta = Float32Array.from(learner.genome);
const logStd = Float64Array.of(-0.5, -0.5);
const policy = { theta, critic, logStd, criticHidden: 16 };

// The env's own world (runEpisode's config and cast) split into groups: the first `learners` bodies learn, the rest play frozen.
function envWorld(seed: number, learners: number, wasm = true, e: EnvSpec = env): CrowdWorld {
  const config = envConfig(e, seed);
  config.eco.wasm = wasm;
  const cast = castFor(e, config, learner, seed, null, {});
  const groups: CrowdGroup[] = [{ name: "main", count: learners, policy: 0 }, { name: "frozen", count: cast.length - learners, policy: null }];
  return { config, cast, seconds: e.seconds, groups };
}
const task = (noiseSeed: number, extra: Partial<CrowdTask> = {}): CrowdTask => ({ noiseSeed, policies: [policy], repeat: 3, gamma: 0.9997, lambda: 0.995, ...extra });

describe("playCrowd", () => {
  it.each([false, true])("with one learning body and the rest frozen, plays playRollout's samples (everyTick %s)", (everyTick) => {
    let died = 0;
    for (const seed of [5, 6, 7, 8]) {
      const ref = playRollout(env, learner.plan, { env: 0, seed, noiseSeed: seed + 100, theta, critic, logStd, repeat: 3, everyTick, poisonPenalty: 0, gamma: 0.995, lambda: 0.95, criticHidden: 16 }, null, {});
      const out = playCrowd(envWorld(seed, 1), task(seed + 100, { everyTick, gamma: 0.995, lambda: 0.95, bootstrap: false, reward: { ...SURVIVAL_REWARD, endEnergy: 0, poisonCost: 0 } }));
      const r = out.rollouts[0]![0]!;
      expect(Array.from(r.obs)).toEqual(Array.from(ref.obs));
      expect(Array.from(r.z)).toEqual(Array.from(ref.z));
      expect(Array.from(r.logp)).toEqual(Array.from(ref.logp));
      expect(r.reward).toBeCloseTo(ref.reward, 9);
      for (let k = 0; k < r.adv.length; k++) {
        expect(r.adv[k]).toBeCloseTo(ref.adv[k]!, 9);
        expect(r.ret[k]).toBeCloseTo(ref.ret[k]!, 9);
      }
      if (!out.outcomes[0]!.alive) died++;
    }
    expect(died).toBeGreaterThan(0); // the learner's death ends both the same way
  });

  it("sums each body's step rewards to its return, and the return to its life, end energy and bites", () => {
    let poisoned = 0;
    let dead = 0;
    let alive = 0;
    for (const seed of [21, 22, 23]) {
      const out = playCrowd(envWorld(seed, 5, true, { ...env, seconds: 15 }), task(seed));
      expect(out.outcomes.length).toBe(8);
      expect(out.rollouts[0]!.map((r) => r.id)).toEqual([0, 1, 2, 3, 4]);
      for (const r of out.rollouts[0]!) {
        const o = out.outcomes[r.id]!;
        let sum = 0;
        for (const x of r.rewards) sum += x;
        expect(sum).toBeCloseTo(r.reward, 12);
        const bonus = o.alive ? SURVIVAL_REWARD.endEnergy * Math.min(1, o.energy / SURVIVAL_REWARD.endEnergyScale) : 0;
        expect(r.reward).toBeCloseTo(o.life / 60 + bonus - SURVIVAL_REWARD.poisonCost * o.poison, 9);
        poisoned += o.poison;
        if (o.alive) alive++;
        else dead++;
      }
    }
    expect(poisoned).toBeGreaterThan(0);
    expect(dead).toBeGreaterThan(0);
    expect(alive).toBeGreaterThan(0);
  });

  it("adds the food reward per bite to the return, leaving the play unchanged", () => {
    let bites = 0;
    for (const seed of [21, 22]) {
      const world = (): CrowdWorld => envWorld(seed, 5, true, { ...env, seconds: 15 });
      const base = playCrowd(world(), task(seed, { everyTick: true }));
      const fed = playCrowd(world(), task(seed, { everyTick: true, reward: { ...SURVIVAL_REWARD, food: 0.7 } }));
      expect(fed.outcomes).toEqual(base.outcomes);
      for (const r of fed.rollouts[0]!) {
        const o = fed.outcomes[r.id]!;
        expect(r.reward - base.rollouts[0]!.find((x) => x.id === r.id)!.reward).toBeCloseTo(0.7 * o.food, 9);
        bites += o.food;
      }
    }
    expect(bites).toBeGreaterThan(0);
  });

  it("adds energy shaping that telescopes to k x (end energy - start energy) at gamma 1, leaving the play unchanged", () => {
    const k = 0.01;
    let dead = 0;
    for (const seed of [21, 22]) {
      const world = (): CrowdWorld => envWorld(seed, 5, true, { ...env, seconds: 15 });
      const base = playCrowd(world(), task(seed, { everyTick: true, gamma: 1 }));
      const shaped = playCrowd(world(), task(seed, { everyTick: true, gamma: 1, reward: { ...SURVIVAL_REWARD, energyPotential: k } }));
      expect(shaped.outcomes).toEqual(base.outcomes);
      for (const r of shaped.rollouts[0]!) {
        const o = shaped.outcomes[r.id]!;
        if (!o.alive) dead++;
        expect(r.reward - base.rollouts[0]!.find((x) => x.id === r.id)!.reward).toBeCloseTo(k * (o.energy - env.learnerEnergy!), 6);
      }
    }
    expect(dead).toBeGreaterThan(0);
  });

  it("adds the energy reward k x (end energy - start energy) at any gamma, leaving the play unchanged", () => {
    const k = 0.01;
    for (const seed of [21, 22]) {
      const world = (): CrowdWorld => envWorld(seed, 5, true, { ...env, seconds: 15 });
      const base = playCrowd(world(), task(seed, { everyTick: true }));
      const paid = playCrowd(world(), task(seed, { everyTick: true, reward: { ...SURVIVAL_REWARD, energyReward: k } }));
      expect(paid.outcomes).toEqual(base.outcomes);
      for (const r of paid.rollouts[0]!) expect(r.reward - base.rollouts[0]!.find((x) => x.id === r.id)!.reward).toBeCloseTo(k * (paid.outcomes[r.id]!.energy - env.learnerEnergy!), 6);
    }
  });

  it("adds the kill reward per kill to the return, leaving the play unchanged", () => {
    let kills = 0;
    for (const seed of [21, 22, 23, 24]) {
      const world = (): CrowdWorld => envWorld(seed, 5, true, { ...env, seconds: 15 });
      const base = playCrowd(world(), task(seed, { everyTick: true }));
      const paid = playCrowd(world(), task(seed, { everyTick: true, reward: { ...SURVIVAL_REWARD, kill: 0.9 } }));
      expect(paid.outcomes).toEqual(base.outcomes);
      for (const r of paid.rollouts[0]!) {
        const o = paid.outcomes[r.id]!;
        expect(r.reward - base.rollouts[0]!.find((x) => x.id === r.id)!.reward).toBeCloseTo(0.9 * o.kills, 9);
        kills += o.kills;
      }
    }
    expect(kills).toBeGreaterThan(0);
  });

  // Oracle over these 12 worlds: 0.511 every-tick, 0.279 held, 0.448 for two frozen groups (the engine's own spread).
  it("with everyTick, a near-deterministic main and a frozen copy of the same theta outlive each other about half the time", { timeout: 180_000 }, () => {
    const founder = loadLearners("founder:oracle", FOUNDERS)[0]!.learner;
    const sz = layerSizes(configFor(draw("plains", 1)), founder.plan);
    const p = { theta: Float32Array.from(founder.genome), critic: randomGenome([sz[0]! + 1, 16, 1], testRng(5)), logStd: Float64Array.of(-20, -20), criticHidden: 16 };
    let share = 0;
    const N = 12;
    for (let i = 0; i < N; i++) {
      const d = draw((["plains", "famine", "brawl"] as const)[i % 3], 500 + i);
      const half = Math.floor(d.crowd / 2);
      const world = buildWorld(d, [{ name: "main", count: half, policy: 0, learner: founder }, { name: "copy", count: d.crowd - half, policy: null, learner: founder }]);
      const { outcomes } = playCrowd(world, { noiseSeed: 31 + i, policies: [p], repeat: 3, gamma: 0.9997, lambda: 0.995, everyTick: true });
      const lives = (group: number): number[] => outcomes.filter((o) => o.group === group).map((o) => o.life);
      const wins = lives(0).flatMap((a) => lives(1).map((b) => (a > b ? 1 : a === b ? 0.5 : 0)));
      share += wins.reduce<number>((a, b) => a + b, 0) / wins.length / N;
    }
    expect(Math.abs(share - 0.5)).toBeLessThan(0.1);
  });

  it("gives the same output for the same seed, on the WASM and the JS path", () => {
    for (const wasm of [true, false]) {
      const a = playCrowd(envWorld(31, 4, wasm), task(9));
      const b = playCrowd(envWorld(31, 4, wasm), task(9));
      expect(b).toEqual(a);
      const c = playCrowd(envWorld(31, 4, wasm), task(10));
      expect(Array.from(c.rollouts[0]![0]!.z)).not.toEqual(Array.from(a.rollouts[0]![0]!.z));
    }
  });

  it("bootstraps a body alive at the time cap on V(s_T), and a dead one on 0", () => {
    const long = { ...env, seconds: 8, learnerEnergy: 300, rivals: [{ species: 0, count: 3, source: "self" as const, energy: 20 }] };
    const out = playCrowd(envWorld(41, 2, true, long), task(4));
    expect(out.full).toBe(true);
    const g = 0.9997 ** 3;
    const r = out.rollouts[0]![0]!;
    expect(out.outcomes[0]!.alive).toBe(true);
    expect(r.boot).not.toBe(0);
    const n = r.ret.length;
    expect(r.ret[n - 1]).toBeCloseTo(r.rewards[n - 1]! + g * r.boot, 12);
    const off = playCrowd(envWorld(41, 2, true, long), task(4, { bootstrap: false })).rollouts[0]![0]!;
    expect(off.boot).toBe(0);
    expect(off.ret[n - 1]).toBeCloseTo(off.rewards[n - 1]!, 12);
    // A body that died ends on 0 even with bootstrap on.
    const deadOne = [21, 22, 23].flatMap((s) => {
      const d = playCrowd(envWorld(s, 5, true, { ...env, seconds: 15 }), task(s));
      return d.rollouts[0]!.filter((x) => !d.outcomes[x.id]!.alive);
    })[0]!;
    expect(deadOne.boot).toBe(0);
    expect(deadOne.ret[deadOne.ret.length - 1]).toBeCloseTo(deadOne.rewards[deadOne.rewards.length - 1]!, 12);
  });

  it("values the final state with no time left", () => {
    // A critic that reads only the time left: V = 0.25 + tanh(time left).
    const stride = sizes[0]! + 1;
    const clock = new Float32Array(critic.length);
    clock[stride - 1] = 1; // time left into the first hidden unit
    clock[16 * stride + 16] = 1; // that unit into the output
    clock[clock.length - 1] = 0.25; // the output's bias
    const out = playCrowd(envWorld(41, 2, true, { ...env, seconds: 8, learnerEnergy: 300, rivals: [{ species: 0, count: 3, source: "self", energy: 20 }] }), task(4, { policies: [{ ...policy, critic: clock }] }));
    const r = out.rollouts[0]![0]!;
    expect(out.full && out.outcomes[0]!.alive).toBe(true);
    expect(r.ret[0]! - r.adv[0]!).toBeCloseTo(0.25 + Math.tanh(1), 2); // the first sample has all of it left
    expect(r.boot).toBeCloseTo(0.25, 9);
    expect(r.vEnd).toBe(r.boot);
  });
});
