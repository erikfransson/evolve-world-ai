import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { BLANK_ENV, castFor, envConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import type { EnvSpec, Learner } from "../../src/typescript/src/sim/rl/env.ts";
import { playCrowd } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import type { CrowdGroup, CrowdTask, CrowdWorld } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import { LeaguePoolImpl, createLeaguePool, inlineLeaguePort } from "../../src/typescript/src/worker/leaguePool.ts";
import type { CrowdJob, LeagueIn, LeagueOut, LeaguePort } from "../../src/typescript/src/worker/leaguePool.ts";
import { testRng } from "./helpers.ts";

const env: EnvSpec = {
  ...BLANK_ENV, id: "league-pool-test", size: [360, 360], food: 10, poison: 8, poisonDamage: 30, foodRegrow: 0.3, seconds: 8, learnerEnergy: 45, collisionDamage: true,
  rivals: [{ species: 0, count: 7, source: "self", energy: 45 }], reward: { survive: 1 / 60 },
};
const learner: Learner = randomLearner(env, 3);
const sizes = layerSizes(envConfig(env, 1), learner.plan);
const rng = testRng(11);
const policy = { theta: Float32Array.from(learner.genome), critic: randomGenome([sizes[0]! + 1, 16, 1], rng), logStd: Float64Array.of(-0.5, -0.5), criticHidden: 16 };

function world(seed: number, learners = 4): CrowdWorld {
  const config = envConfig(env, seed);
  const cast = castFor(env, config, learner, seed, null, {});
  const groups: CrowdGroup[] = [{ name: "main", count: learners, policy: 0 }, { name: "frozen", count: cast.length - learners, policy: null }];
  return { config, cast, seconds: env.seconds, groups };
}
const task = (noiseSeed: number): CrowdTask => ({ noiseSeed, policies: [policy], repeat: 3, gamma: 0.9997, lambda: 0.995 });
const jobs = (seeds: number[]): CrowdJob[] => seeds.map((s) => ({ world: world(s), task: task(s + 100) }));

describe("league pool", () => {
  it("returns what sequential playCrowd returns, in job order, for 1 and 2 threads", async () => {
    const list = jobs([1, 2, 3, 4, 5]);
    const ref = list.map((j) => playCrowd(j.world, j.task));
    expect(new Set(ref.map((r) => r.ticks)).size).toBeGreaterThan(0);
    for (const threads of [1, 2]) {
      const pool = createLeaguePool(threads);
      try {
        const out = await pool.play(list);
        expect(out).toEqual(ref); // typed arrays compare by content
        const again = await pool.play(list); // the pool is reusable across rounds
        expect(again).toEqual(ref);
      } finally {
        pool.close();
      }
    }
  }, 120_000);

  it("plays updated weights in the next round and leaves the caller's arrays intact", async () => {
    const pool = createLeaguePool(2);
    try {
      const j = jobs([7, 8]);
      const before = Array.from(policy.theta);
      const first = await pool.play(j);
      expect(Array.from(policy.theta)).toEqual(before);
      const moved = { ...policy, theta: policy.theta.map((v) => v + 0.3) };
      const j2 = j.map((x) => ({ ...x, task: { ...x.task, policies: [moved] } }));
      const second = await pool.play(j2);
      expect(second).toEqual(j2.map((x) => playCrowd(x.world, x.task)));
      expect(second[0]!.rollouts[0]![0]!.obs).not.toEqual(first[0]!.rollouts[0]![0]!.obs);
    } finally {
      pool.close();
    }
  }, 120_000);

  it("rejects when a world throws, then stays broken", async () => {
    for (const threads of [1, 2]) {
      const pool = createLeaguePool(threads);
      const bad = jobs([1, 2, 3]);
      bad[1] = { world: { ...bad[1]!.world, groups: [{ name: "x", count: 1, policy: 0 }] }, task: bad[1]!.task }; // cast does not match the groups
      await expect(pool.play(bad)).rejects.toThrow(/cast does not match/);
      await expect(pool.play(jobs([1]))).rejects.toThrow();
      pool.close();
    }
  }, 120_000);

  it("rejects a second play while one runs", async () => {
    const pool = createLeaguePool(2);
    try {
      const p = pool.play(jobs([1, 2]));
      await expect(pool.play(jobs([3]))).rejects.toThrow(/already running/);
      expect((await p).length).toBe(2);
    } finally {
      pool.close();
    }
  }, 120_000);

  it("close() rejects a play in flight and terminates every helper", async () => {
    const pool = createLeaguePool(2);
    const p = pool.play(jobs([1, 2, 3, 4]));
    pool.close();
    await expect(p).rejects.toThrow(/pool closed/);
    await expect(pool.play(jobs([1]))).rejects.toThrow(/pool closed/);
    let terminated = 0;
    const ports: LeaguePort[] = [0, 1, 2].map(() => ({ ...inlineLeaguePort(), terminate: () => { terminated++; } }));
    new LeaguePoolImpl(ports).close();
    expect(terminated).toBe(3);
  }, 120_000);

  it("a helper that dies fails the run and terminates the others", async () => {
    let terminated = 0;
    let crash: (e: unknown) => void = () => {};
    const quiet: LeaguePort = { post: () => {}, onMessage: () => {}, onError: (cb) => { crash = cb; }, terminate: () => { terminated++; } };
    const other: LeaguePort = { ...quiet, onError: () => {} };
    const pool = new LeaguePoolImpl([quiet, other]);
    const p = pool.play(jobs([1, 2]));
    crash(new Error("league helper exited with code 1"));
    await expect(p).rejects.toThrow(/exited/);
    expect(terminated).toBe(2);
  }, 120_000);

  it("sends each distinct genome once per helper", async () => {
    const sent: LeagueIn[] = [];
    const spy: LeaguePort = { ...inlineLeaguePort(), post: (m: LeagueIn) => { sent.push(m); } };
    const pool = new LeaguePoolImpl([spy]);
    void pool.play(jobs([1, 2, 3])).catch(() => {});
    const round = sent.find((m) => m.type === "round") as Extract<LeagueIn, { type: "round" }>;
    expect(round.genomes.length).toBe(3); // the learner's genome, theta and critic, shared by all three jobs
    pool.close();
  });
});
