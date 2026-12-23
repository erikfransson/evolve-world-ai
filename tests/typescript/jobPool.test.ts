import { JobPool, inlinePort, jobHelper } from "../../src/typescript/src/worker/jobPool.ts";
import type { JobCall, JobPort, JobPoolOptions } from "../../src/typescript/src/worker/jobPool.ts";

// Jobs that add: y = base + x, plus the critic's first weight for a job that lacks its critic.
type Job = { x: number; needsCritic?: true; bad?: true };
type Msg = { base: number };
type Done = { y: number };
type TestPort = JobPort<Job, Msg, Done>;
type In = Parameters<TestPort["post"]>[0];
type Out = Parameters<Parameters<TestPort["onMessage"]>[0]>[0];

function helper(): (msg: In) => Out[] {
  let base = 0;
  const answer = jobHelper<Job, Done>((job) => {
    if (job.bad) throw new Error("bad job");
    const y = base + job.x;
    return job.needsCritic ? (w) => ({ y: y + w[0]! }) : { y };
  });
  return (msg) => {
    if ("base" in msg) {
      base = msg.base;
      return [];
    }
    return [answer(msg)];
  };
}
const inline = (): TestPort => inlinePort(helper());

// A port under the test's control: replies wait for flush(), and crash() reports an error.
function manual(play = true): { port: TestPort; sent: In[]; flush: () => void; crash: (e: Error) => void; ended: () => number } {
  const help = helper();
  const sent: In[] = [];
  let queue: Out[] = [];
  let callback: (out: Out) => void = () => {};
  let onError: (e: unknown) => void = () => {};
  let ended = 0;
  return {
    port: {
      post: (msg) => {
        sent.push(msg);
        if (play) queue.push(...help(msg));
      },
      onMessage: (cb) => { callback = cb; }, onError: (cb) => { onError = cb; }, terminate: () => { ended++; },
    },
    sent, flush: () => { const out = queue; queue = []; out.forEach((o) => callback(o)); }, crash: (e) => onError(e), ended: () => ended,
  };
}
const make = (ports: TestPort[], o: Partial<JobPoolOptions<Job, Msg, Done>> = {}): JobPool<Job, Msg, Done> => new JobPool(ports, { inFlight: 2, stallMs: 1000, hello: () => [], fallback: null, ...o });
const jobs = (n: number, from = 0): Job[] => Array.from({ length: n }, (_, i) => ({ x: from + i }));
const ys = async (p: Promise<Done[]>): Promise<number[]> => (await p).map((d) => d.y);
const call = (list: Job[], more: Partial<JobCall<Job, Msg>> = {}): JobCall<Job, Msg> => ({ jobs: list, what: "sum", ...more });
const range = (n: number, from = 0): number[] => Array.from({ length: n }, (_, i) => from + i);
const quietly = async (run: () => Promise<void>): Promise<void> => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await run();
  } finally {
    warn.mockRestore();
  }
};

describe("JobPool", () => {
  it("returns the results in job order, whatever helper is first, and is reusable", async () => {
    const a = manual();
    const b = manual();
    const pool = make([a.port, b.port], { hello: () => [{ base: 100 }] });
    const run = ys(pool.run(call(jobs(7))));
    for (let k = 0; k < 7; k++) [b, a][k % 2]!.flush();
    expect(await run).toEqual(range(7, 100));
    expect(await ys(make([inline()]).run(call([])))).toEqual([]);
    pool.tell({ base: 200 });
    const again = ys(pool.run(call(jobs(2))));
    a.flush();
    b.flush();
    expect(await again).toEqual([200, 201]);
  });

  it("queues inFlight jobs per helper, but only one when few are left", () => {
    const [a, b] = [manual(), manual()];
    make([a.port, b.port]).run(call(jobs(9)));
    expect([a.sent.length, b.sent.length]).toEqual([2, 2]);
    const [c, d] = [manual(), manual()];
    make([c.port, d.port]).run(call(jobs(3)));
    expect([c.sent.length, d.sent.length]).toEqual([1, 1]);
    const e = manual();
    make([e.port], { inFlight: 1 }).run(call(jobs(9)));
    expect(e.sent.length).toBe(1);
  });

  it("sends `before` once to every helper, ahead of its jobs", async () => {
    const ports = [manual(), manual()];
    const pool = make(ports.map((p) => p.port));
    const run = ys(pool.run(call(jobs(2), { before: () => ({ msg: { base: 5 }, transfer: [] }) })));
    ports.forEach((p) => p.flush());
    expect(await run).toEqual([5, 6]);
    for (const p of ports) expect(p.sent.map((m) => "base" in m)).toEqual([true, false]);
  });

  it("serves a background call last", async () => {
    const a = manual();
    const pool = make([a.port], { inFlight: 1 });
    const back = ys(pool.run(call(jobs(3), { background: true })));
    const front = ys(pool.run(call(jobs(2, 10))));
    for (let k = 0; k < 5; k++) a.flush();
    expect([await back, await front]).toEqual([[0, 1, 2], [10, 11]]);
    expect(a.sent.map((m) => (m as Job).x)).toEqual([0, 10, 11, 1, 2]);
  });

  it("a job that throws breaks the pool for good, and its error rejects every call", async () => {
    const pool = make([inline(), inline()]);
    const both = Promise.allSettled([pool.run(call([{ x: 0 }, { x: 1, bad: true }])), pool.run(call(jobs(9), { background: true }))]);
    for (const r of await both) expect(String((r as PromiseRejectedResult).reason)).toMatch(/sum failed: bad job/);
    await expect(pool.run(call(jobs(1)))).rejects.toThrow(/bad job/);
  });

  it("a post that throws rejects the call at once", async () => {
    const port: TestPort = { ...inline(), post: () => { throw new Error("DataCloneError"); } };
    const pool = make([port]);
    await expect(pool.run(call(jobs(1)))).rejects.toThrow(/DataCloneError/);
    await expect(pool.run(call(jobs(1)))).rejects.toThrow(/DataCloneError/);
  });

  it("close() rejects the calls in flight and later ones, and terminates every helper once", async () => {
    const ports = [manual(), manual()];
    const pool = make(ports.map((p) => p.port));
    const run = pool.run(call(jobs(5)));
    pool.close();
    pool.close();
    await expect(run).rejects.toThrow("pool closed");
    await expect(pool.run(call(jobs(1)))).rejects.toThrow("pool closed");
    expect(ports.map((p) => p.ended())).toEqual([1, 1]);
  });

  it("a helper that dies after a result, or without a fallback, breaks the pool", async () => {
    const a = manual();
    const pool = make([a.port], { fallback: inline });
    const run = pool.run(call(jobs(5)));
    a.flush();
    a.crash(new Error("helper died"));
    await expect(run).rejects.toThrow("helper died");
    const b = manual();
    const other = make([b.port, inline()]).run(call(jobs(5)));
    b.crash(new Error("no worker"));
    await expect(other).rejects.toThrow("no worker");
  });

  it("falls back when a helper fails before the first result: every call goes again with what a helper needs, and the old helpers are not heard", () => quietly(async () => {
    const [a, b] = [manual(), manual()];
    const spare = manual();
    let base = 1;
    const pool = make([a.port, b.port], { hello: () => [{ base }], fallback: () => spare.port });
    const first = ys(pool.run(call(jobs(5))));
    base = 100; // hello says what is true now
    b.crash(new Error("no nested workers"));
    a.crash(new Error("no nested workers either"));
    a.flush(); // late replies, with the old base
    for (let k = 0; k < 5; k++) spare.flush();
    expect(await first).toEqual(range(5, 100));
    expect(spare.sent.slice(1).map((m) => (m as Job).x)).toEqual(range(5)); // every job once
    expect([a.ended(), b.ended(), spare.ended()]).toEqual([1, 1, 0]);
    const next = pool.run(call(jobs(1)));
    spare.crash(new Error("died")); // one fallback only
    await expect(next).rejects.toThrow("died");
  }));

  it("breaks when no job is played or finished for stallMs, and a finished call leaves no timer", async () => {
    vi.useFakeTimers();
    try {
      const a = manual();
      const pool = make([a.port], { inFlight: 1 });
      const late = new Promise<Float32Array>(() => {});
      const run = expect(pool.run(call(jobs(3).map((j) => ({ ...j, needsCritic: true as const })), { lateCritic: late }))).rejects.toThrow(/no sum finished for 1 s/);
      for (let k = 0; k < 3; k++) {
        await vi.advanceTimersByTimeAsync(900);
        expect(a.ended()).toBe(0);
        a.flush(); // a played job counts as progress
      }
      await vi.advanceTimersByTimeAsync(1100);
      await run;
      expect(a.ended()).toBe(1);
      expect(await ys(make([inline()]).run(call(jobs(3))))).toEqual([0, 1, 2]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("JobPool with a late critic", () => {
  const waiting = (n: number, from = 0): Job[] => jobs(n, from).map((j) => ({ ...j, needsCritic: true as const }));
  const deferred = (): { late: Promise<Float32Array>; give: (w: number) => void } => {
    let resolve: (w: Float32Array) => void = () => {};
    return { late: new Promise((r) => (resolve = r)), give: (w) => resolve(Float32Array.of(w)) };
  };
  const turn = (): Promise<void> => new Promise((r) => setTimeout(r));

  it("plays every job before the weights are in", async () => {
    const { late, give } = deferred();
    const a = manual();
    const run = ys(make([a.port]).run(call(waiting(5), { lateCritic: late })));
    for (let k = 0; k < 5; k++) a.flush();
    expect(a.sent.length).toBe(5);
    give(1000);
    await turn();
    a.flush();
    expect(await run).toEqual(range(5, 1000));
  });

  it("two calls at once each get their own weights, in whatever order these come, with jobs still in flight or not handed out", async () => {
    const [p, q] = [deferred(), deferred()];
    const a = manual();
    const pool = make([a.port]);
    const first = ys(pool.run(call(waiting(5), { lateCritic: p.late })));
    const second = ys(pool.run(call(waiting(5), { lateCritic: q.late })));
    a.flush();
    q.give(2000);
    await turn();
    for (let k = 0; k < 8; k++) a.flush();
    expect(await second).toEqual(range(5, 2000));
    p.give(1000);
    await turn();
    a.flush();
    expect(await first).toEqual(range(5, 1000));
  });

  it("a job without a critic is an error when the call names none, also after a call with one", async () => {
    const pool = make([inline()]);
    expect(await ys(pool.run(call(waiting(2), { lateCritic: Promise.resolve(Float32Array.of(7)) })))).toEqual([7, 8]);
    await expect(pool.run(call(waiting(2)))).rejects.toThrow("sum without a critic");
  });

  it("goes on over a fallback, with the weights in before it", () => quietly(async () => {
    const a = manual(false);
    const pool = make([a.port], { fallback: inline });
    const run = ys(pool.run(call(waiting(3), { lateCritic: Promise.resolve(Float32Array.of(50)) })));
    await turn();
    a.crash(new Error("no nested workers"));
    expect(await run).toEqual([50, 51, 52]);
  }));

  it("weights that never come break the pool with their error", async () => {
    await expect(make([inline()]).run(call(waiting(1), { lateCritic: Promise.reject(new Error("critic lost")) }))).rejects.toThrow("critic lost");
  });
});
