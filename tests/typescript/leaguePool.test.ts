import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { BLANK_ENV, castFor, envConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import type { EnvSpec, Learner } from "../../src/typescript/src/sim/rl/env.ts";
import { playCrowd } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import type { CrowdGroup, CrowdJob, CrowdTask, CrowdWorld } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { parseFounders } from "../../src/typescript/src/live/founders.ts";
import { heldEpisodes, heldScore, scoreOfRows } from "../../src/typescript/src/sim/rl/heldScore.ts";
import { withFounders } from "../../src/typescript/src/sim/rl/library.ts";
import { LeaguePool, inlineLeaguePort } from "../../src/typescript/src/worker/leaguePool.ts";
import type { LeagueIn, LeaguePort } from "../../src/typescript/src/worker/leaguePool.ts";
import { createLeaguePool } from "../../src/typescript/src/worker/nodePool.ts";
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

  it("close() rejects a play in flight, and later ones", async () => {
    const pool = createLeaguePool(2);
    const p = pool.play(jobs([1, 2, 3, 4]));
    pool.close();
    await expect(p).rejects.toThrow(/pool closed/);
    await expect(pool.play(jobs([1]))).rejects.toThrow(/pool closed/); // not "already running"
  }, 120_000);

  it("plays the held-out check's episodes on the helpers, also after a fallback: the rows score as heldScore on one thread", async () => {
        const founders = parseFounders(JSON.parse(readFileSync(new URL("../../src/typescript/public/live-founders.json", import.meta.url), "utf8")));
    const assets = { pool: null, library: withFounders({}, founders) };
    const l: Learner = { plan: founders[0]!.plan, genome: Float32Array.from(founders[0]!.genome) };
    const list = heldEpisodes(l, 1);
    const ref = heldScore(l, 1, null, assets.library);
    expect(ref).not.toEqual(heldScore(l, 1, null, {})); // the assets matter
    const threaded = createLeaguePool(2);
    let crash: (e: unknown) => void = () => {};
    const dead: LeaguePort = { post: () => {}, onMessage: () => {}, onError: (cb) => { crash = cb; }, terminate: () => {} };
    const falling = new LeaguePool([dead], inlineLeaguePort);
    try {
      threaded.setAssets(assets);
      expect(scoreOfRows(await threaded.episodes(list), 1)).toEqual(ref);
      expect((await threaded.play(jobs([1]))).length).toBe(1); // and rounds go on
      falling.setAssets(assets);
      const p = falling.episodes(list);
      crash(new Error("league helper failed to load"));
      expect(scoreOfRows(await p, 1)).toEqual(ref);
    } finally {
      threaded.close();
      falling.close();
    }
  }, 120_000);

  it("sends each distinct genome once per helper", async () => {
    const sent: LeagueIn[][] = [[], []];
    const ports: LeaguePort[] = sent.map((log) => {
      const inline = inlineLeaguePort();
      return { ...inline, post: (m: LeagueIn) => { log.push(m); inline.post(m); } };
    });
    const pool = new LeaguePool(ports);
    try {
      expect((await pool.play(jobs([1, 2, 3]))).length).toBe(3);
      for (const log of sent) {
        const rounds = log.filter((m) => m.type === "round") as Extract<LeagueIn, { type: "round" }>[];
        expect(rounds.length).toBe(1);
        expect(rounds[0]!.genomes.length).toBe(3); // the learner's genome, theta and critic, shared by all three jobs
      }
    } finally {
      pool.close();
    }
  }, 120_000);

  it("threaded close() terminates every worker", async () => {
    const spy = vi.spyOn(Worker.prototype, "terminate");
    try {
      const pool = createLeaguePool(2);
      await pool.play(jobs([1, 2]));
      const before = spy.mock.calls.length;
      pool.close();
      expect(spy.mock.calls.length - before).toBe(2);
      await Promise.all(spy.mock.results.slice(before).map((r) => r.value)); // the threads are gone when terminate resolves
    } finally {
      spy.mockRestore();
    }
  }, 120_000);
});
