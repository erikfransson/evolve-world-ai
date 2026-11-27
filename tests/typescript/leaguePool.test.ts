import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { BLANK_ENV, castFor, envConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import type { EnvSpec, Learner } from "../../src/typescript/src/sim/rl/env.ts";
import { playCrowd } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import type { CrowdGroup, CrowdTask, CrowdWorld } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import { Worker } from "node:worker_threads";
import { LeaguePoolImpl, createLeaguePool, inlineLeaguePort, workerPorts } from "../../src/typescript/src/worker/leaguePool.ts";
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

  it("with a fallback, a helper that fails to load before the first result plays every world on the fallback", async () => {
    let terminated = 0;
    let crash: (e: unknown) => void = () => {};
    const quiet: LeaguePort = { post: () => {}, onMessage: () => {}, onError: (cb) => { crash = cb; }, terminate: () => { terminated++; } };
    const other: LeaguePort = { ...quiet, onError: () => {} };
    const pool = new LeaguePoolImpl([quiet, other], inlineLeaguePort);
    const js = jobs([1, 2]);
    const p = pool.play(js);
    crash(new Error("league helper failed to load"));
    expect(await p).toEqual(js.map((j) => playCrowd(j.world, j.task)));
    expect(terminated).toBe(2);
    pool.close();
  }, 120_000);

  it("sends each distinct genome once per helper", async () => {
    const sent: LeagueIn[][] = [[], []];
    const ports: LeaguePort[] = sent.map((log) => {
      const inline = inlineLeaguePort();
      return { ...inline, post: (m: LeagueIn) => { log.push(m); inline.post(m); } };
    });
    const pool = new LeaguePoolImpl(ports);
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

  it("a post that throws rejects play() at once and does not wedge the pool", async () => {
    for (const where of ["round", "play"] as const) {
      let terminated = 0;
      const inline = inlineLeaguePort();
      const port: LeaguePort = { ...inline, terminate: () => { terminated++; }, post: (m: LeagueIn) => { if (m.type === where) throw new Error("DataCloneError"); inline.post(m); } };
      const pool = new LeaguePoolImpl([port]);
      await expect(pool.play(jobs([1]))).rejects.toThrow(/DataCloneError/);
      await expect(pool.play(jobs([1]))).rejects.toThrow(/DataCloneError/); // not "already running"
      expect(terminated).toBe(1);
    }
  });

  it("stall watchdog: a silent helper rejects after the timeout and the helpers are terminated; completion disarms it", async () => {
    vi.useFakeTimers();
    try {
      let terminated = 0;
      const silent: LeaguePort = { post: () => {}, onMessage: () => {}, onError: () => {}, terminate: () => { terminated++; } };
      const stuck = new LeaguePoolImpl([silent, { ...silent }]);
      const p = stuck.play(jobs([1]));
      const assertion = expect(p).rejects.toThrow(/seem stuck/);
      await vi.advanceTimersByTimeAsync(599_000);
      expect(terminated).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      await assertion;
      expect(terminated).toBe(2);

      const ok = new LeaguePoolImpl([{ ...inlineLeaguePort(), terminate: () => { terminated++; } }]);
      const q = ok.play(jobs([1]));
      await vi.advanceTimersByTimeAsync(0);
      expect((await q).length).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(700_000);
      expect(terminated).toBe(2); // the disarmed timer did not fire
    } finally {
      vi.useRealTimers();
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

  it("a worker that fails to start terminates the ones already running", () => {
    const made: Worker[] = [];
    let n = 0;
    const spawn = (): Worker => {
      if (++n === 3) throw new Error("spawn failed");
      const w = new Worker("setInterval(() => {}, 1000)", { eval: true });
      made.push(w);
      return w;
    };
    const spy = vi.spyOn(Worker.prototype, "terminate");
    try {
      expect(() => workerPorts(3, spawn)).toThrow(/spawn failed/);
      expect(spy.mock.calls.length).toBe(2);
    } finally {
      spy.mockRestore();
      for (const w of made) void w.terminate();
    }
  });
});
