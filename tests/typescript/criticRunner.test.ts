import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { BLANK_ENV, castFor, envConfig, layoutConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import type { EnvSpec } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { playCrowd } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import type { CrowdJob } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import { BackpropTrainer } from "../../src/typescript/src/sim/rl/backpropTrainer.ts";
import { Ppo } from "../../src/typescript/src/sim/rl/ppo.ts";
import { playRollout } from "../../src/typescript/src/sim/rl/rollout.ts";
import type { PpoOptions } from "../../src/typescript/src/sim/rl/ppo.ts";
import type { Rollout } from "../../src/typescript/src/sim/rl/rollout.ts";
import { criticHelper, criticRunner } from "../../src/typescript/src/worker/criticRunner.ts";
import type { CriticPort, CriticReply } from "../../src/typescript/src/worker/criticRunner.ts";
import { LeaguePool, inlineLeaguePort } from "../../src/typescript/src/worker/leaguePool.ts";
import type { LeaguePort } from "../../src/typescript/src/worker/leaguePool.ts";
import { createLeaguePool, createNodeCriticRunner, createNodeRlPool } from "../../src/typescript/src/worker/nodePool.ts";
import { testRng } from "./helpers.ts";

const env = { ...envById("nibble")!, seconds: 3 };
const learner = randomLearner(env, 1);
const sizes = layerSizes(layoutConfig(env.world), learner.plan);
const make = (options: Partial<PpoOptions>): Ppo => new Ppo([env], learner, sizes, { episodes: 2, epochs: 3, minibatch: 64, diag: true, ...options }, 7, null, null);
type Inner = { tasks(): Parameters<typeof playRollout>[2][] };
const batch = (ppo: Ppo): Rollout[] => (ppo as unknown as Inner).tasks().map((t) => playRollout(env, learner.plan, t, null, {}));
const state = (p: Ppo): string => JSON.stringify([p.save(), p.lastDiag, p.lastEpochs, p.lastKl]);

// A critic port on this thread whose reply waits for release().
function heldPort(answer: (reply: CriticReply) => CriticReply = (r) => r): { port: CriticPort; release: () => void } {
  let callback: (r: CriticReply) => void = () => {};
  let reply: CriticReply | null = null;
  return {
    port: { post: (job) => { reply = answer(criticHelper(structuredClone(job))); }, onMessage: (cb) => { callback = cb; }, onError: () => {}, terminate: () => {} },
    release: () => callback(reply!),
  };
}

describe("critic runner", () => {
  const runner = createNodeCriticRunner(2)!;
  afterAll(() => runner.close());

  for (const [name, options] of [["plain", {}], ["return norm", { returnNorm: true }], ["early KL stop", { targetKl: 1e-6, returnNorm: true }], ["time-blind critic", { criticTime: false }], ["warm-up", { criticWarmup: 2 }]] as [string, Partial<PpoOptions>][]) {
    it(`gives the same updates as one thread: ${name}`, async () => {
      const a = make(options);
      const b = make(options);
      const g = make(options); // plays the rollouts, so a and b see the same batches
      b.critic.setRunner(runner);
      for (let k = 0; k < 3; k++) {
        const rollouts = batch(g);
        a.learn(rollouts);
        b.learn(rollouts);
        await b.critic.settle();
      }
      expect(state(b)).toBe(state(a));
    });
  }

  it("refuses to save, load or learn on while the critic trains", async () => {
    const { port, release } = heldPort();
    const ppo = make({});
    const saved = ppo.save();
    const rollouts = batch(make({}));
    ppo.critic.setRunner(criticRunner(port));
    ppo.learn(rollouts);
    for (const f of [() => ppo.save(), () => ppo.load(saved), () => ppo.learn(rollouts), () => ppo.step()]) expect(f).toThrow(/still training/);
    release();
    await ppo.critic.settle();
    expect(ppo.save().iter).toBe(1);
  });

  it("a runner that fails is dropped and its half trained on this thread", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { port, release } = heldPort(() => ({ error: "boom" }));
      const post = vi.spyOn(port, "post");
      const a = make({ returnNorm: true });
      const b = make({ returnNorm: true });
      const g = make({ returnNorm: true });
      b.critic.setRunner(criticRunner(port));
      for (let k = 0; k < 2; k++) {
        const rollouts = batch(g);
        a.learn(rollouts);
        b.learn(rollouts);
        if (k === 0) release();
        await b.critic.settle();
      }
      expect(state(b)).toBe(state(a));
      expect(post).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("training with episodes that play while the critic trains gives the one-thread weights", async () => {
    const train = async (threads: number): Promise<string> => {
      const pool = createNodeRlPool({ envs: [env], plan: learner.plan, pool: null, library: {} }, threads);
      const critic = createNodeCriticRunner(threads);
      try {
        const t = new BackpropTrainer(learner, [env], { episodes: 7, minibatch: 64 }, pool, 3, null, {}, critic); // more episodes than the helpers queue
        for (let k = 0; k < 4; k++) await t.step();
        await t.ppo.critic.settle();
        return state(t.ppo);
      } finally {
        pool.close();
        critic?.close();
      }
    };
    expect(await train(2)).toBe(await train(1));
  }, 60_000);
});

describe("league pool with a late critic", () => {
  const crowdEnv: EnvSpec = { ...BLANK_ENV, id: "late-critic-test", size: [300, 300], food: 10, seconds: 4, learnerEnergy: 45, rivals: [{ species: 0, count: 3, source: "self", energy: 45 }], reward: { survive: 1 / 60 } };
  const l = randomLearner(crowdEnv, 3);
  const inputs = layerSizes(envConfig(crowdEnv, 1), l.plan)[0]!;
  const critic = randomGenome([inputs + 1, 16, 1], testRng(11));
  const jobs = (weights: Float32Array | null): CrowdJob[] => [1, 2, 3, 4, 5].map((seed) => {
    const config = envConfig(crowdEnv, seed);
    const cast = castFor(crowdEnv, config, l, seed, null, {});
    return { world: { config, cast, seconds: crowdEnv.seconds, groups: [{ name: "main", count: cast.length, policy: 0 }] }, task: { noiseSeed: seed, policies: [{ theta: Float32Array.from(l.genome), critic: weights, logStd: Float64Array.of(-0.5, -0.5), criticHidden: 16 }], repeat: 3, gamma: 0.9997, lambda: 0.995 } };
  });
  const ref = jobs(critic).map((j) => playCrowd(j.world, j.task));

  it("plays every world before the critic is in, on fewer helpers than worlds, and gives the results of a critic known from the start", async () => {
    let played = 0;
    let give: (w: Float32Array) => void = () => {};
    const late = new Promise<Float32Array>((resolve) => (give = resolve));
    const inline = inlineLeaguePort();
    const port: LeaguePort = { ...inline, onMessage: (cb) => inline.onMessage((out) => { if ("played" in out && ++played === 5) give(critic); cb(out); }) };
    const pool = new LeaguePool([port]);
    expect(await pool.play(jobs(null), late)).toEqual(ref);
    expect(played).toBe(5);
    expect(await pool.play(jobs(critic))).toEqual(ref); // the next round names its critic again
    pool.close();
  }, 60_000);

  it("works on threads and on a fallback port, with the critic in early", async () => {
    let crash: (e: unknown) => void = () => {};
    const dead: LeaguePort = { post: () => {}, onMessage: () => {}, onError: (cb) => { crash = cb; }, terminate: () => {} };
    const falling = new LeaguePool([dead], inlineLeaguePort);
    const threaded = createLeaguePool(2);
    try {
      expect(await threaded.play(jobs(null), Promise.resolve(critic))).toEqual(ref);
      const p = falling.play(jobs(null), Promise.resolve(critic));
      await Promise.resolve();
      crash(new Error("league helper failed to load"));
      expect(await p).toEqual(ref);
    } finally {
      threaded.close();
      falling.close();
    }
  }, 60_000);
});
