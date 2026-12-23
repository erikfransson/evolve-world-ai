import { deriveSeed } from "../../src/typescript/src/sim/rng.ts";
import { randomLearner, scoreLearner } from "../../src/typescript/src/sim/rl/env.ts";
import type { EnvSpec, Library } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { recordEpisode } from "../../src/typescript/src/sim/rl/recording.ts";
import { Worker } from "node:worker_threads";
import { createNodeRlPool, nodePorts } from "../../src/typescript/src/worker/nodePool.ts";
import { RlPool, batchSizes, inlineRlPort, rlHelper } from "../../src/typescript/src/worker/rlPool.ts";
import type { RlDone, RlJob, RlPort, RlSetup, RlTask } from "../../src/typescript/src/worker/rlPool.ts";

const short = (id: string): EnvSpec => ({ ...envById(id)!, seconds: 6 });
const envs = [short("minefield"), short("rivals")];
const learner = randomLearner(envs[0]!, 3);
const library: Library = {};
const setup: RlSetup = { envs, plan: learner.plan, pool: null, library };
const genomes = [0, 1, 2].map((k) => Float32Array.from(learner.genome, (v, i) => v + 0.05 * Math.sin(i + k)));
const tasks: RlTask[] = genomes.flatMap((genome) => envs.flatMap((_, env) => [11, 12, 13].map((seed) => ({ env, genome, seed }))));
const serialRewards = tasks.map((t) => scoreLearner(envs[t.env]!, { plan: learner.plan, genome: t.genome }, [t.seed], null, library).reward);

// A helper on this thread that replies in a scrambled order, as threads with episodes of different lengths do.
function scrambledPort(): RlPort {
  const help = rlHelper();
  let callback: (done: RlDone) => void = () => {};
  const held: RlDone[] = [];
  return {
    post: (job: RlJob) => {
      for (const done of help(job)) {
        held.unshift(done); // newest first
        queueMicrotask(() => held.length && callback(held.shift()!));
      }
    },
    onMessage: (cb) => { callback = cb; },
    onError: () => {},
    terminate: () => {},
  };
}

describe("RlPool", () => {
  it("rejects, instead of hanging, when an episode throws, on this thread or a helper", async () => {
    for (const pool of [new RlPool([inlineRlPort()], setup), new RlPool([scrambledPort(), scrambledPort()], setup)]) {
      await expect(pool.rewards([{ env: 99, genome: genomes[0]!, seed: 1 }])).rejects.toThrow(/episode failed/);
      await expect(pool.rewards(tasks)).rejects.toThrow(/episode failed/); // the pool stays broken
    }
  });

  it("gives the serial rewards from one inline helper", async () => {
    const pool = new RlPool([inlineRlPort()], setup);
    expect(await pool.rewards(tasks)).toEqual(serialRewards);
  });

  it("gives the serial rewards in task order from several helpers answering out of order", async () => {
    const pool = new RlPool([scrambledPort(), scrambledPort(), scrambledPort()], setup);
    expect(await pool.rewards(tasks)).toEqual(serialRewards);
  });

  it("gives the serial rewards in task order across many batches and after a plan change", async () => {
    const many = Array.from({ length: 5 }, () => tasks).flat(); // 90 tasks over 2 helpers
    const pool = new RlPool([scrambledPort(), scrambledPort()], setup);
    expect(await pool.rewards(many)).toEqual(many.map((t) => scoreLearner(envs[t.env]!, { plan: learner.plan, genome: t.genome }, [t.seed], null, library).reward));
    const other = randomLearner(envs[0]!, 9);
    pool.setPlan(other.plan);
    const mine = [11, 12, 13].map((seed) => ({ env: 0, genome: other.genome, seed }));
    expect(await pool.rewards(mine)).toEqual(mine.map((t) => scoreLearner(envs[0]!, other, [t.seed], null, library).reward));
  });

  it("gives the serial rewards from worker_threads", async () => {
    const pool = createNodeRlPool(setup, 3);
    try {
      expect(await pool.rewards(tasks)).toEqual(serialRewards);
    } finally {
      pool.close();
    }
  });

  it("records the same episodes as recordEpisode, with inputs only where asked", async () => {
    const pool = createNodeRlPool(setup, 2);
    try {
      const shows = genomes.map((genome, k) => ({ env: k % 2, genome, seed: deriveSeed(5, k, 0x5404) }));
      const got = await pool.recordings(shows, 2, (k) => k === 0);
      shows.forEach((t, k) => {
        const want = recordEpisode(envs[t.env]!, { plan: learner.plan, genome: t.genome }, t.seed, null, library, 2, k === 0);
        expect(got[k]!.result).toEqual(want.result);
        expect(got[k]!.frames).toBe(want.frames);
        expect(got[k]!.inputSize).toBe(want.inputSize);
        expect(got[k]!.creatureData).toEqual(want.creatureData);
      });
      expect(got[0]!.inputSize).toBeGreaterThan(0);
      expect(got[1]!.inputSize).toBe(0);
    } finally {
      pool.close();
    }
  });

  it("falls back to the caller's thread when the helpers fail before a result", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let fail: (error: unknown) => void = () => {};
    const broken: RlPort = { post: () => {}, onMessage: () => {}, onError: (cb) => { fail = cb; }, terminate: () => {} };
    const pool = new RlPool([broken], setup);
    const result = pool.rewards(tasks);
    fail(new Error("no nested workers"));
    expect(await result).toEqual(serialRewards);
    warn.mockRestore();
  });
});

describe("RlPool with calls side by side", () => {
  it("serves a background call last, and both get their own results", async () => {
    const order: string[] = [];
    const inner = inlineRlPort();
    const port: RlPort = { ...inner, post: (job) => { if ("seed" in job || job.type === "batch") order.push(job.type); inner.post(job); } };
    const pool = new RlPool([port], setup);
    const back = pool.rewards(tasks, true);
    const front = pool.recordings(tasks.slice(0, 3), 2, () => false);
    expect(await back).toEqual(serialRewards);
    expect(await front).toEqual(tasks.slice(0, 3).map((t) => recordEpisode(envs[t.env]!, { plan: learner.plan, genome: t.genome }, t.seed, null, library, 2, false)));
    const first = order.indexOf("record");
    expect(order.slice(first, first + 3)).toEqual(["record", "record", "record"]); // ahead of the batches not yet handed out
    expect(order.slice(first + 3).length).toBeGreaterThan(0);
    pool.close();
  });

  it("splits episodes into batches that shrink towards the end", () => {
    for (const [total, helpers] of [[1, 7], [100, 4], [5000, 7], [12, 1]] as const) {
      const sizes = batchSizes(total, helpers);
      expect(sizes.reduce((a, b) => a + b, 0)).toBe(total);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(16);
      expect(sizes.every((n, i) => n >= 1 && (i === 0 || n <= sizes[i - 1]!))).toBe(true);
      expect(sizes.at(-1)).toBe(1);
    }
  });
});

describe("nodePorts", () => {
  it("terminates the workers already running when a later one fails to start", () => {
    const made: Worker[] = [];
    const spawn = (): Worker => {
      if (made.length === 2) throw new Error("spawn failed");
      const w = new Worker("setInterval(() => {}, 1000)", { eval: true });
      made.push(w);
      return w;
    };
    const spy = vi.spyOn(Worker.prototype, "terminate");
    try {
      expect(() => nodePorts(3, spawn, "helper")).toThrow(/spawn failed/);
      expect(spy.mock.contexts).toEqual(made);
    } finally {
      spy.mockRestore();
      for (const w of made) void w.terminate();
    }
  });
});
