import { createHash } from "node:crypto";
import { layerSizes } from "../../src/typescript/src/sim/brain.ts";
import { layoutConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { Mlp, Ppo, computeGae, playRollout } from "../../src/typescript/src/sim/rl/ppo.ts";
import type { PpoOptions, Rollout } from "../../src/typescript/src/sim/rl/ppo.ts";

const env = { ...envById("nibble")!, seconds: 3 };
const learner = randomLearner(env, 1);
const sizes = layerSizes(layoutConfig(env.world), learner.plan);
const make = (options: Partial<PpoOptions>): Ppo => new Ppo([env], learner, sizes, { episodes: 2, epochs: 2, minibatch: 64, ...options }, 7, null, null);

const fingerprint = (p: Ppo): string => {
  const h = createHash("md5");
  const s = p.save();
  h.update(JSON.stringify([s.theta, s.critic, s.logStd, s.rng, s.policyAdam.t]));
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

type Inner = { tasks(): Parameters<typeof playRollout>[2][]; critic: Float32Array };
const playBatch = (ppo: Ppo): Rollout[] => (ppo as unknown as Inner).tasks().map((t) => playRollout(env, learner.plan, t, null, {}));
const criticAt = (ppo: Ppo, rollouts: Rollout[]): number[] => {
  const stride = sizes[0]! + 1;
  const net = new Mlp([stride, ppo.options.criticHidden, 1]);
  const critic = (ppo as unknown as Inner).critic;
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
  it("keeps the critic's outputs unchanged when only the statistics move, and survives save and load", () => {
    const ppo = make({ returnNorm: true });
    const before = criticAt(ppo, base);
    (ppo as unknown as { updateReturnStats(r: Float64Array): void }).updateReturnStats(Float64Array.from([5, 9, 40, -3]));
    const out = criticAt(ppo, base);
    for (let i = 0; i < before.length; i++) expect(out[i]).toBeCloseTo(before[i]!, 3);
    ppo.learn(scaled);
    const again = make({ returnNorm: true });
    again.load(JSON.parse(JSON.stringify(ppo.save())));
    const a = criticAt(ppo, base);
    const b = criticAt(again, base);
    for (let i = 0; i < a.length; i++) expect(b[i]).toBeCloseTo(a[i]!, 3);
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
