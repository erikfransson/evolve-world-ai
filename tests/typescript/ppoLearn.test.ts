import { createHash } from "node:crypto";
import { layerSizes } from "../../src/typescript/src/sim/brain.ts";
import { layoutConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { Mlp } from "../../src/typescript/src/sim/rl/mlp.ts";
import { Ppo } from "../../src/typescript/src/sim/rl/ppo.ts";
import { computeGae, playRollout } from "../../src/typescript/src/sim/rl/rollout.ts";
import type { PpoOptions } from "../../src/typescript/src/sim/rl/ppo.ts";
import type { Rollout } from "../../src/typescript/src/sim/rl/rollout.ts";

const env = { ...envById("nibble")!, seconds: 3 };
const learner = randomLearner(env, 1);
const sizes = layerSizes(layoutConfig(env.world), learner.plan);
const make = (options: Partial<PpoOptions>): Ppo => new Ppo([env], learner, sizes, { episodes: 2, epochs: 2, minibatch: 64, ...options }, 7, null, null);

const fingerprint = (p: Ppo, full = false): string => {
  const h = createHash("md5");
  const s = p.save();
  h.update(JSON.stringify(full ? s : [s.theta, s.critic, s.logStd, s.rng, s.policyAdam.t]));
  return h.digest("hex");
};

describe("Ppo defaults", () => {
  it("is bit-identical to the version before learn, sampleCap and return normalisation", () => {
    const ppo = make({});
    ppo.step();
    ppo.step();
    expect(fingerprint(ppo)).toBe("ba02d47e154e6f9cdd0fa9a91bbf1c4c");
  });
});

type Inner = { tasks(): Parameters<typeof playRollout>[2][] };
const playBatch = (ppo: Ppo): Rollout[] => (ppo as unknown as Inner).tasks().map((t) => playRollout(env, learner.plan, t, null, {}));
const criticAt = (ppo: Ppo, rollouts: Rollout[]): number[] => {
  const stride = sizes[0]! + 1;
  const net = new Mlp([stride, ppo.options.criticHidden, 1]);
  const critic = ppo.critic.raw;
  return rollouts.flatMap((r) => Array.from({ length: r.logp.length }, (_, k) => net.forward(critic, r.obs, k * stride)[0]!));
};

describe("Ppo.learn", () => {
  it("gives the same update as step() on the rollouts step() would have played", () => {
    const a = make({});
    const b = make({});
    const rollouts = playBatch(b);
    a.step();
    b.learn(rollouts);
    expect(fingerprint(b)).toBe(fingerprint(a));
    expect(b.episodesPlayed).toBe(2);
  });

  it("rejects batches that do not fit", () => {
    const ppo = make({});
    const r = playBatch(make({}))[0]!;
    expect(() => ppo.learn([])).toThrow();
    expect(() => ppo.learn([{ ...r, adv: r.adv.slice(1) }])).toThrow();
    expect(() => ppo.learn([{ ...r, ret: Float64Array.from(r.ret, () => NaN) }])).toThrow();
  });
});

describe("sampleCap", () => {
  const rollouts = playBatch(make({}));
  const total = rollouts.reduce((s, r) => s + r.logp.length, 0);
  const cap = Math.floor(total / 2);
  it("trains on exactly cap samples, the same ones every time", () => {
    const a = make({ sampleCap: cap, diag: true });
    const b = make({ sampleCap: cap });
    const full = make({});
    a.learn(rollouts);
    b.learn(rollouts);
    full.learn(rollouts);
    expect(a.lastDiag!.samples).toBe(cap);
    expect(fingerprint(a)).toBe(fingerprint(b));
    expect(fingerprint(a)).not.toBe(fingerprint(full));
  });
  it("draws different samples for a different seed at the same iteration", () => {
    const a = make({ sampleCap: cap });
    const b = new Ppo([env], learner, sizes, { episodes: 2, epochs: 2, minibatch: 64, sampleCap: cap }, 8, null, null);
    const sub = (p: Ppo): Float64Array => (p as unknown as { subsample(b: unknown, c: number): { logp: Float64Array } }).subsample({ obs: new Float32Array(total * (sizes[0]! + 1)), stride: sizes[0]! + 1, z: new Float64Array(total * 2), logp: Float64Array.from({ length: total }, (_, i) => i), adv: new Float64Array(total), ret: new Float64Array(total), n: total }, cap).logp;
    expect(Array.from(sub(a))).not.toEqual(Array.from(sub(b)));
  });
  it("leaves a batch under the cap alone", () => {
    const a = make({ sampleCap: total + 5 });
    const b = make({});
    a.learn(rollouts);
    b.learn(rollouts);
    expect(fingerprint(a)).toBe(fingerprint(b));
  });
  it("rejects a bad cap", () => {
    expect(() => make({ sampleCap: -1 })).toThrow();
    expect(() => make({ sampleCap: 1.5 })).toThrow();
  });
});

describe("returnNorm", () => {
  const base = playBatch(make({}));
  const scaled: Rollout[] = base.map((r) => ({ ...r, ret: r.ret.map((v) => 1000 + 300 * v), adv: r.adv }));
  const err = (ppo: Ppo): number => {
    const v = criticAt(ppo, scaled);
    const ret = scaled.flatMap((r) => Array.from(r.ret));
    return Math.sqrt(v.reduce((s, x, i) => s + (x - ret[i]!) ** 2, 0) / v.length);
  };
  it("fits large returns much faster than the raw critic", () => {
    const raw = make({ epochs: 4, minibatch: 32 });
    const norm = make({ epochs: 4, minibatch: 32, returnNorm: true });
    for (let i = 0; i < 40; i++) {
      raw.learn(scaled);
      norm.learn(scaled);
    }
    expect(err(norm)).toBeLessThan(0.3 * err(raw));
  });
  type Norm = { updateStats(normed: Float32Array, r: Float64Array): void; normed: Float32Array; stats: { mean: number; variance: number } };
  // The trained copy's output, de-normalised (out * sd + mean): the function the critic stands for.
  const trainedAt = (ppo: Ppo, rollouts: Rollout[]): number[] => {
    const n = ppo.critic as unknown as Norm;
    const stride = sizes[0]! + 1;
    const net = new Mlp([stride, ppo.options.criticHidden, 1]);
    const sd = Math.max(Math.sqrt(n.stats.variance), 1e-3);
    return rollouts.flatMap((r) => Array.from({ length: r.logp.length }, (_, k) => net.forward(n.normed, r.obs, k * stride)[0]! * sd + n.stats.mean));
  };
  it("keeps the critic's function unchanged when only the statistics move", () => {
    const ppo = make({ returnNorm: true });
    const n = ppo.critic as unknown as Norm;
    n.updateStats(n.normed, Float64Array.from([2, 3, 1, 4]));
    const before = trainedAt(ppo, base);
    n.updateStats(n.normed, Float64Array.from([500, 900, 4000, -300]));
    const after = trainedAt(ppo, base);
    expect(n.stats.mean).toBeGreaterThan(100);
    for (let i = 0; i < before.length; i++) expect(after[i]).toBeCloseTo(before[i]!, 2);
  });
  it("floors the return sd for a near-constant batch", () => {
    const ppo = make({ returnNorm: true });
    ppo.learn(base.map((r) => ({ ...r, ret: r.ret.map(() => 3) })));
    ppo.learn(scaled);
    const n = ppo.critic as unknown as Norm;
    expect(n.stats.variance).toBeGreaterThan(1);
    for (const w of [...n.normed, ...criticAt(ppo, base)]) expect(Number.isFinite(w)).toBe(true);
    expect(Math.max(...criticAt(ppo, base).map(Math.abs))).toBeLessThan(1e5);
  });
  it("resumes bit-exactly after save and load", () => {
    const a = make({ returnNorm: true });
    a.learn(scaled);
    const b = make({ returnNorm: true });
    b.load(JSON.parse(JSON.stringify(a.save())));
    expect(fingerprint(b, true)).toBe(fingerprint(a, true));
    a.learn(base);
    b.learn(base);
    expect(fingerprint(b, true)).toBe(fingerprint(a, true));
  });
});

describe("computeGae", () => {
  it("bootstraps a survivor from the last value and treats a death as terminal", () => {
    const r = [1, 1, 1];
    const v = [0.5, 0.5, 0.5];
    const dead = computeGae(r, v, 3, 0.9, 0.95, 0);
    const cut = computeGae(r, v, 3, 0.9, 0.95, 10);
    expect(cut.adv[2]! - dead.adv[2]!).toBeCloseTo(9, 12);
    expect(cut.ret[0]!).toBeGreaterThan(dead.ret[0]!);
    expect(dead.adv[2]).toBeCloseTo(1 - 0.5, 12);
  });
});

describe("lr scale and anchor", () => {
  const rollouts = playBatch(make({}));
  const moved = (p: Ppo): number => Math.hypot(...Array.from(p.theta, (x, i) => x - learner.genome[i]!));
  it("setLrScale shrinks the step and scale 1 changes nothing", () => {
    const a = make({});
    const one = make({});
    const half = make({});
    one.setLrScale(1);
    half.setLrScale(0.25);
    a.learn(rollouts);
    one.learn(rollouts);
    half.learn(rollouts);
    expect(fingerprint(one)).toBe(fingerprint(a));
    expect(moved(half)).toBeLessThan(0.5 * moved(a));
  });
  it("anchor 1/lr puts the weights back on the start after every step", () => {
    const p = make({ lr: 0.01, anchor: 100 });
    p.learn(rollouts);
    expect(Array.from(p.theta)).toEqual(Array.from(learner.genome));
    const free = make({ lr: 0.01 });
    free.learn(rollouts);
    expect(moved(free)).toBeGreaterThan(0);
  });
});
