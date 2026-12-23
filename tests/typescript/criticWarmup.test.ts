import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerSizes } from "../../src/typescript/src/sim/brain.ts";
import { layoutConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { Ppo } from "../../src/typescript/src/sim/rl/ppo.ts";
import { playRollout } from "../../src/typescript/src/sim/rl/rollout.ts";
import type { PpoOptions } from "../../src/typescript/src/sim/rl/ppo.ts";
import type { Rollout } from "../../src/typescript/src/sim/rl/rollout.ts";
import { runSelfPlay } from "../../src/typescript/src/selfPlay.ts";
import type { RoundLog, SelfPlayOptions } from "../../src/typescript/src/selfPlay.ts";

// --critic-warmup K: the first K updates train the critic only; the policy keeps playing but its weights, log-std and Adam stay put.
const tiny: Partial<SelfPlayOptions> = { rounds: 3, worlds: 2, regimes: ["plains"], crowd: 6, seconds: 6, founders: "oracle,rammer", snapshotEvery: 1, sampleCap: 0, quiet: true };
const core = (l: RoundLog): Omit<RoundLog, "cpu" | "wall" | "learnSec" | "playSec" | "evalSec"> => { const { cpu: _c, wall: _w, learnSec: _l, playSec: _p, evalSec: _e, ...rest } = l; return rest; };
const dir = mkdtempSync(join(tmpdir(), "warm-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const saved = (f: string): { ppo: { theta: number[]; critic: number[]; logStd: number[]; policyAdam: { t: number } }; settings: Record<string, unknown> } => JSON.parse(readFileSync(f, "utf8"));

describe("selfPlay --critic-warmup", () => {
  it("moves the critic and not the policy during warm-up, then trains the policy", async () => {
    const s0 = join(dir, "s0.json"), s2 = join(dir, "s2.json"), s3 = join(dir, "s3.json");
    await runSelfPlay({ ...tiny, rounds: 0, state: s0, criticWarmup: 2 });
    const warm = await runSelfPlay({ ...tiny, rounds: 2, state: s2, criticWarmup: 2 });
    const [a, b] = [saved(s0), saved(s2)];
    expect(b.ppo.theta).toEqual(a.ppo.theta);
    expect(b.ppo.logStd).toEqual(a.ppo.logStd);
    expect(b.ppo.policyAdam.t).toBe(0);
    expect(b.ppo.critic).not.toEqual(a.ppo.critic);
    expect(warm.logs.map((l) => l.warmup)).toEqual([true, true]);
    expect(warm.logs.map((l) => l.updates)).toEqual([0, 0]);
    expect(warm.logs.every((l) => l.snapshot === null)).toBe(true);
    const after = await runSelfPlay({ ...tiny, rounds: 3, state: s3, criticWarmup: 2 });
    expect(saved(s3).ppo.theta).not.toEqual(a.ppo.theta);
    expect(after.logs.map((l) => l.updates)).toEqual([0, 0, 1]);
    expect(after.logs[2]!.warmup).toBeUndefined();
  }, 240_000);

  it("counts only policy updates in the lr schedule", async () => {
    const decay = { lrDecay: 4, lrEnd: 0.1, rounds: 3 };
    const plain = await runSelfPlay({ ...tiny, ...decay });
    const warm = await runSelfPlay({ ...tiny, ...decay, rounds: 4, criticWarmup: 1 });
    expect(warm.logs.slice(1).map((l) => l.lr)).toEqual(plain.logs.map((l) => l.lr));
    expect(plain.logs[2]!.lr).toBeLessThan(plain.logs[0]!.lr);
  }, 240_000);

  it("resumes in the middle of the warm-up to the same result", async () => {
    const opts = { ...tiny, criticWarmup: 2 };
    const whole = await runSelfPlay(opts);
    const state = join(dir, "mid.json");
    await runSelfPlay({ ...opts, state, chunk: 1e-9 }); // one warm-up round, then stops
    const second = await runSelfPlay({ ...opts, state });
    expect(second.logs.map(core)).toEqual(whole.logs.slice(1).map(core));
    expect(Array.from(second.learner.genome)).toEqual(Array.from(whole.learner.genome));
  }, 240_000);

  it("is off by default: 0 equals unset, and a state saved without it resumes with it off but not with it on", async () => {
    const plain = await runSelfPlay(tiny);
    const zero = await runSelfPlay({ ...tiny, criticWarmup: 0 });
    expect(zero.logs.map(core)).toEqual(plain.logs.map(core));
    expect(plain.logs.some((l) => "warmup" in l)).toBe(false);
    const state = join(dir, "old.json");
    await runSelfPlay({ ...tiny, state, chunk: 1e-9 });
    expect("criticWarmup" in saved(state).settings).toBe(false);
    await expect(runSelfPlay({ ...tiny, criticWarmup: 2, state })).rejects.toThrow(/cannot resume/);
    await runSelfPlay({ ...tiny, criticWarmup: 0, state });
  }, 240_000);
});

describe("Ppo criticWarmup (the Arena's trainer)", () => {
  const env = { ...envById("nibble")!, seconds: 3 };
  const learner = randomLearner(env, 1);
  const sizes = layerSizes(layoutConfig(env.world), learner.plan);
  const make = (options: Partial<PpoOptions>): Ppo => new Ppo([env], learner, sizes, { episodes: 2, epochs: 2, minibatch: 64, ...options }, 7, null, null);
  type Inner = { tasks(): Parameters<typeof playRollout>[2][] };
  const batch = (p: Ppo): Rollout[] => (p as unknown as Inner).tasks().map((t) => playRollout(env, learner.plan, t, null, {}));

  it("holds the policy for K updates while the critic learns, and equals no warm-up after the first K", () => {
    const p = make({ criticWarmup: 2 });
    const start = p.save();
    p.learn(batch(p));
    p.learn(batch(p));
    const mid = p.save();
    expect(mid.theta).toEqual(start.theta);
    expect(mid.logStd).toEqual(start.logStd);
    expect(mid.policyAdam.t).toBe(0);
    expect(mid.critic).not.toEqual(start.critic);
    const rollouts = batch(p);
    const q = make({});
    q.load(p.save()); // the same state, without the warm-up
    p.learn(rollouts);
    q.learn(rollouts);
    expect(p.save().theta).not.toEqual(start.theta);
    expect(p.save()).toEqual(q.save());
  });

  it("is a no-op when 0 or unset", () => {
    const a = make({});
    const b = make({ criticWarmup: 0 });
    a.step();
    b.step();
    expect(b.save()).toEqual(a.save());
  });
});
