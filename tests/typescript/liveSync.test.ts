// @vitest-environment node
// @ts-expect-error the web tsconfig finds no types for the server's ws
import { WebSocket } from "../../server/node_modules/ws/wrapper.mjs";
import { startAdmin } from "../../server/src/admin.ts";
import { SLOWEST_STRIDE, frameBudget, sendStride } from "../../server/src/budget.ts";
import { LIMITS, LIVE, MAX_POPULATION } from "../../server/src/config.ts";
import { LiveWorld, runTicks } from "../../server/src/liveWorld.ts";
import { FRAME_MS, startPublic } from "../../server/src/public.ts";
import type { PublicServer } from "../../server/src/public.ts";
import { Saves } from "../../server/src/saves.ts";
import { StateStore } from "../../server/src/state.ts";
import { ItemMirror } from "../../src/typescript/src/live/items.ts";
import { MAX_DELTAS, MSG_DELTA, MSG_DETAIL, MSG_ITEMS, creatureFrameBytes, decodeCreatures, decodeDelta, decodeItems, deltaMessage, encodeDeltaChunk } from "../../src/typescript/src/live/protocol.ts";
import { encodeCreatures } from "./frameOracle.ts";
import type { Stats } from "../../src/typescript/src/live/protocol.ts";
import { decodeDetail, encodeDetail } from "../../src/typescript/src/live/detail.ts";
import { HIDDEN_CLOSE_MS, LiveLink, cleanStats, historyAxis } from "../../src/typescript/src/live/connection.ts";
import { LiveScene } from "../../src/typescript/src/live/scene.ts";
import type { ThinkPool } from "../../src/typescript/src/worker/ecoPool.ts";
import { scratchDir, smallConfig } from "./liveHelpers.ts";

// Findings of the v2 review: message order, full item sets, frame numbering, stalled and failing ticks, selection under the rate limit.
type Limits = typeof LIMITS;
const servers: PublicServer[] = [];
async function serve(port: number, change: Partial<Limits> = {}, world = grown()): Promise<{ pub: PublicServer; world: LiveWorld }> {
  const pub = startPublic("127.0.0.1", port, world, { ...LIMITS, ...change });
  servers.push(pub);
  await new Promise<void>((r) => (pub.http.listening ? r() : pub.http.once("listening", () => r())));
  return { pub, world };
}
function grown(): LiveWorld {
  const world = new LiveWorld(smallConfig(), null);
  for (let i = 0; i < 30; i++) world.step();
  return world;
}
const sockets: WebSocket[] = [];
afterEach(() => {
  for (const ws of sockets.splice(0)) ws.terminate();
  for (const s of servers.splice(0)) s.close();
  vi.restoreAllMocks();
});
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// A viewer that logs what it gets ("hello", "stats", "bin1" for creatures, "bin2" items...) and mirrors the items.
interface Client {
  ws: WebSocket;
  log: string[];
  mirror: ItemMirror;
  open: Promise<void>;
}
function client(port: number, world: LiveWorld): Client {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  sockets.push(ws);
  const c: Client = { ws, log: [], mirror: new ItemMirror(), open: new Promise((r) => ws.on("open", () => r())) };
  ws.on("message", (d: Buffer, bin: boolean) => {
    c.log.push(bin ? `bin${d[0]}` : JSON.parse(d.toString()).t);
    if (!bin) return;
    const slots = world.eco.world.count;
    if (d[0] === MSG_ITEMS) c.mirror.reset(decodeItems(d, world.world, slots));
    else if (d[0] === MSG_DELTA) for (const delta of decodeDelta(d, world.world, slots)) for (const op of delta.ops) c.mirror.apply(op.slot, op.kind, op.x, op.y);
  });
  ws.on("error", () => {});
  return c;
}
const inFlight = (world: LiveWorld, on: boolean): void => void ((world as unknown as { inFlight: boolean }).inFlight = on);
const pending = (world: LiveWorld): number => (world as unknown as { pending: unknown[] }).pending.length;

function sameItems(mirror: ItemMirror, world: LiveWorld): boolean {
  const w = world.eco.world;
  let n = 0;
  for (let s = 0; s < w.count; s++) {
    if (w.kinds[s]) n++;
    if (mirror.kindAt(s) !== (w.kinds[s] ? w.kinds[s] : 0)) return false;
  }
  return n === mirror.count;
}

describe("public server: order and item sets", () => {
  // Red without the ready flag: frame jobs queued during a tick ran before the hello job, sent the items the client then dropped,
  // and used up the connect allowance, so the viewer never got a full set.
  it("sends nothing before a viewer's hello, even when its hello waits behind a tick", async () => {
    const port = 62450;
    const world = grown();
    const one = world.itemsSize() + world.creatureFrame().length;
    await serve(port, { connectBurstBytes: 0, connectBytesPerSecond: Math.round(one * 1.05) }, world);
    await wait(600);
    inFlight(world, true); // a tick waits for the helpers: the frame loop queues its work
    await wait(250);
    const c = client(port, world);
    await c.open;
    await wait(100);
    inFlight(world, false);
    await world.tick();
    for (let i = 0; i < 10; i++) {
      world.step();
      await wait(200);
    }
    expect(c.log[0]).toBe("hello");
    expect(c.log).toContain("bin2");
    expect(sameItems(c.mirror, world)).toBe(true);
  });

  // Red without full sets from the frame budget: 40 viewers waited ~20 s for the connect allowance, with no creature frames meanwhile.
  it("after a reload, 40 viewers get their item sets within seconds and creature frames while they wait", async () => {
    const port = 62451;
    const world = grown();
    const full = world.itemsSize();
    const perViewer = world.creatureFrame().length * 5;
    const budget = Math.round((40 * perViewer) / 2);
    const connect = 2 * full;
    const { pub } = await serve(port, { maxViewers: 100, acceptBurst: 100, acceptsPerSecond: 100, connectBurstBytes: 0, connectBytesPerSecond: connect, textBytesPerViewer: 10, detailBytesPerViewer: 0, maxSendBytesPerSecond: budget + connect + 100 * 10 }, world);
    await wait(300);
    const cs = Array.from({ length: 40 }, () => client(port, world));
    await Promise.all(cs.map((c) => c.open));
    await vi.waitFor(() => expect(pub.viewers()).toBe(40));
    await vi.waitFor(() => expect(cs.every((c) => c.log.includes("bin2"))).toBe(true), { timeout: 6000, interval: 100 });
    for (const c of cs) c.log.length = 0;
    const t0 = Date.now();
    world.onReseed!();
    await vi.waitFor(() => expect(cs.every((c) => c.log.includes("bin2"))).toBe(true), { timeout: 6000, interval: 100 });
    expect(Date.now() - t0).toBeLessThan(5000);
    const framesFirst = cs.filter((c) => { const i = c.log.indexOf("bin1"); return i >= 0 && i < c.log.indexOf("bin2"); }).length;
    expect(framesFirst).toBeGreaterThan(0);
    world.step();
    await wait(1200);
    expect(cs.every((c) => sameItems(c.mirror, world))).toBe(true);
  }, 30_000);

  // Red without the guard in sendFrames: a full set on top of a backed-up queue passed hardBufferedBytes, so a slow viewer that fell
  // behind was dropped instead of resynced. Here any set passes the level, so after a reload the viewer gets frames and waits for its set.
  it("sends no full item set that would take a viewer's queue past the drop level", async () => {
    const port = 62455;
    const world = grown();
    await serve(port, { hardBufferedBytes: world.itemsSize(), maxBufferedBytes: 10_000_000 }, world);
    await wait(300);
    const c = client(port, world);
    await c.open;
    await vi.waitFor(() => expect(c.log).toContain("bin1"), { timeout: 4000, interval: 50 });
    c.log.length = 0;
    world.onReseed!();
    for (let i = 0; i < 6; i++) {
      world.step();
      await wait(200);
    }
    expect(c.log).toContain("bin1");
    expect(c.log).not.toContain("bin2");
    expect(c.ws.readyState).toBe(c.ws.OPEN);
  });

  // Red without the drop: a reader too slow to ever take its set stayed connected on creature frames for good.
  it("drops a viewer that cannot take the item set it needs for longer than slowDropMs", async () => {
    const port = 62456;
    const world = grown();
    await serve(port, { hardBufferedBytes: world.itemsSize(), maxBufferedBytes: 10_000_000, slowDropMs: 600 }, world);
    await wait(300);
    const c = client(port, world);
    await c.open;
    await vi.waitFor(() => expect(c.log).toContain("bin1"), { timeout: 4000, interval: 50 });
    world.onReseed!();
    await vi.waitFor(() => expect(c.ws.readyState).toBe(c.ws.CLOSED), { timeout: 5000, interval: 100 });
  });

  it("sizes the full item set without encoding it", () => {
    const world = grown();
    for (let i = 0; i < 60; i++) {
      world.step();
      expect(world.itemsSize()).toBe(world.itemsFrame().length);
    }
  });

  // Red without frames++ in a finally: a frame that failed after sending kept its number, the next frame's changes replaced it in
  // the feed, and the viewer that had it never got those changes.
  it("a frame that fails half way never reuses its number, so the items stay in sync", async () => {
    const port = 62452;
    const { world } = await serve(port);
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.refreshWatched = () => {
      throw new Error("boom"); // after the frames went out
    };
    const c = client(port, world);
    await vi.waitFor(() => expect(c.log).toContain("bin2"));
    for (let i = 0; i < 8; i++) {
      for (let k = 0; k < 5; k++) world.step();
      await wait(250);
    }
    await wait(300);
    expect(c.log.filter((m) => m === "bin5").length).toBeGreaterThan(3);
    expect(sameItems(c.mirror, world)).toBe(true);
  });

  // Red without one pending job per loop: each 200 ms the frame loop queued another job behind the stalled tick.
  it("keeps at most one frame job and one stats job waiting during a stalled tick", async () => {
    const port = 62453;
    const { world } = await serve(port, { statsEveryMs: 200 });
    await wait(300);
    inFlight(world, true);
    await wait(1500);
    expect(pending(world)).toBeLessThanOrEqual(2);
    inFlight(world, false);
    await world.tick();
  });
});

describe("upload budget", () => {
  // Red without it: the detail allowance of every viewer slot came on top of the budget.
  it("sets aside every viewer's detail allowance", () => {
    const limits = { maxSendBytesPerSecond: 3_000_000, connectBytesPerSecond: 300_000, maxViewers: 100, textBytesPerViewer: 2000, detailBytesPerViewer: 3000 };
    expect(frameBudget(limits)).toBe(3_000_000 - 300_000 - 100 * 5000);
    expect(frameBudget(LIMITS) + LIMITS.connectBytesPerSecond + LIMITS.maxViewers * (LIMITS.textBytesPerViewer + LIMITS.detailBytesPerViewer)).toBe(LIMITS.maxSendBytesPerSecond);
  });

  // Red without the cap: huge item changes gave an infinite stride, and no viewer got another frame.
  it("never stops frames when item changes pass the budget, it slows them to at most SLOWEST_STRIDE", () => {
    expect(sendStride(100, 100_000, 30_000, 3_000_000, 300_000)).toBe(14); // changes share like frames, at most a full set per frame
    expect(sendStride(100, 100_000, 1e9, 3_000_000, 1e9)).toBe(SLOWEST_STRIDE);
    expect(sendStride(100, 100_000, 0, 0)).toBe(SLOWEST_STRIDE);
    expect(sendStride(100, 100_000, 0, -5)).toBe(SLOWEST_STRIDE);
    expect(sendStride(10_000, 100_000, 0, 3_000_000)).toBe(SLOWEST_STRIDE);
  });

  // Red at the old SLOWEST_STRIDE of 25: 100 viewers let in at a low population took 4.6 MB/s of creature frames once the world grew to
  // 12000, twice the frame budget, so the creature-frame bound did not hold. Item changes come on top (each viewer gets the world's
  // change rate, at most a full item set per frame it gets); this covers the creature frames only.
  it("keeps the most viewers inside the frame budget at the population cap, at the slowest stride", () => {
    const full = (creatureFrameBytes(MAX_POPULATION) * 1000) / FRAME_MS; // bytes per second of one viewer at every frame
    expect((LIMITS.maxViewers * full) / SLOWEST_STRIDE).toBeLessThanOrEqual(frameBudget(LIMITS));
    expect(sendStride(LIMITS.maxViewers, full, 0, frameBudget(LIMITS))).toBeLessThanOrEqual(SLOWEST_STRIDE);
  });

  // Red at MAX_DELTAS 32: at strides 33 to 60 a viewer's last frame had left the delta ring on each of its turns, so it needed a full item set every time.
  it("keeps the slowest stride inside the delta window, so a viewer at it still gets item changes", () => {
    expect(SLOWEST_STRIDE).toBeLessThanOrEqual(MAX_DELTAS);
    expect(MAX_DELTAS).toBeLessThanOrEqual(255); // the u8 count of a DELTA message
  });
});

describe("failing ticks", () => {
  // Red without the finally: work queued during a tick that then threw waited forever.
  it("runs the work queued during a tick even when the tick throws, and counts the failures", async () => {
    const world = grown();
    inFlight(world, true);
    let ran = false;
    const job = world.whenIdle(() => (ran = true));
    inFlight(world, false);
    world.eco.step = () => {
      throw new Error("engine bug");
    };
    await expect(world.tick()).rejects.toThrow("engine bug");
    await job;
    expect(ran).toBe(true);
    expect(world.failedTicks).toBe(1);
    await expect(world.tick()).rejects.toThrow();
    expect(world.failedTicks).toBe(2);
  });

  // Red without the check: a world whose ticks fail was written over the last good save.
  it("does not save a world whose ticks are failing", async () => {
    const world = grown();
    const store = new StateStore(scratchDir("evolve-sync-"));
    const saves = new Saves(world, store);
    world.failedTicks = 3;
    await expect(saves.save()).rejects.toThrow(/failing/);
    expect(store.list()).toEqual([]);
    world.failedTicks = 0;
    await expect(saves.save()).resolves.toMatch(/saved/);
  });

  it("the tick loop gives up after maxTickFailures failures in a row", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fake = { failedTicks: 0, advance: async (): Promise<number> => { fake.failedTicks++; throw new Error("bad"); } };
      const fatal = vi.fn();
      runTicks(fake, 50, fatal);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fatal).toHaveBeenCalledTimes(1);
      expect(fake.failedTicks).toBe(50);
    } finally {
      vi.useRealTimers();
    }
  });

  // A loop driver for runTicks that stops it through its failure path (maxFailures 1) once stop() was called.
  function driver(advance: () => Promise<number>): { live: Pick<LiveWorld, "advance" | "failedTicks">; stop: () => void; stopped: Promise<void> } {
    let stopping = false;
    let done!: () => void;
    const stopped = new Promise<void>((r) => (done = r));
    const live = {
      failedTicks: 0,
      advance: async (): Promise<number> => {
        if (!stopping) return advance();
        live.failedTicks = 1;
        throw new Error("test stop");
      },
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    runTicks(live, 1, () => done());
    return { live, stop: () => void (stopping = true), stopped };
  }
  const spin = (ms: number): void => {
    const t = performance.now();
    while (performance.now() - t < ms);
  };

  // Red with setTimeout(loop, 0) on the behind path: time stands still for timers here, so the loop would stop after its first slice.
  it("runs the next slice at once while behind, without a timer sleep", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      let slices = 0;
      const d = driver(async () => (slices++, 0));
      for (let turn = 0; turn < 100; turn++) await new Promise((done) => setImmediate(done));
      expect(slices).toBeGreaterThanOrEqual(100); // one a turn of the event loop
      d.stop();
      await d.stopped;
    } finally {
      vi.useRealTimers();
    }
  });

  // Red with a microtask or synchronous loop on the behind path: sockets and timers were never served while the world was behind.
  it("serves sockets and timers between slices while behind", async () => {
    const port = 62470;
    await serve(port);
    let slices = 0;
    const d = driver(async () => (slices++, spin(10), 0)); // every slice ends behind, as at 3300 creatures on a busy host
    try {
      const c = client(port, grown());
      await vi.waitFor(() => expect(c.log).toContain("hello"), { timeout: 5000 });
      c.ws.send("ping");
      await vi.waitFor(() => expect(c.log).toContain("pong"), { timeout: 5000 });
      let fired = false;
      setTimeout(() => (fired = true), 30);
      await vi.waitFor(() => expect(fired).toBe(true), { timeout: 5000 });
      expect(slices).toBeGreaterThan(3);
    } finally {
      d.stop();
      await d.stopped;
    }
  });

  // Red without the cap in advance: a 10 s stall owed 900 ticks, all run back to back on the behind path.
  it("holds the catch-up cap after a stall, over several behind slices", async () => {
    const world = grown();
    let clock = performance.now();
    const realNow = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 1)); // every read moves 1 ms, so a slice ends after about 15 ticks
    const waits: number[] = [];
    try {
      await world.advance();
      const before = world.eco.tick;
      clock += 10_000;
      const d = driver(async () => {
        const w = await world.advance();
        waits.push(w);
        if (w > 0) d.stop(); // caught up
        return w;
      });
      await d.stopped;
      const cap = LIMITS.maxCatchUpS / world.config.dt;
      expect(waits.filter((w) => w === 0).length).toBeGreaterThan(1); // the catch-up took several slices on the behind path
      expect(world.eco.tick - before).toBeGreaterThanOrEqual(cap - 1);
      expect(world.eco.tick - before).toBeLessThan(cap + 15); // the cap plus the ticks the mocked clock owed during the slices
    } finally {
      vi.mocked(performance.now).mockImplementation(realNow);
    }
  });

  // The server loop on a mocked clock: each tick costs `cost` ms, and after each slice the clock moves by the wait advance returns
  // (0 while behind: runTicks goes on at once). Returns the simulated seconds per wall second and the ticks run.
  async function paced(cost: number, seconds: number, stallMs = 0): Promise<{ speed: number; ticks: number }> {
    let clock = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const world = grown(); // on the mocked clock: on the real one, the time a busy machine takes to grow it is owed as ticks
    let ticks = 0;
    world.eco.step = () => {
      clock += cost;
      ticks++;
    };
    try {
      clock += stallMs; // a stall (a long save, a suspended laptop) before the measured run
      const start = clock;
      while (clock - start < seconds * 1000) {
        const w = await world.advance(); // not clock += await ...: that reads clock before the ticks moved it
        clock += w;
      }
      return { speed: (ticks * world.config.dt * 1000) / (clock - start), ticks };
    } finally {
      vi.mocked(performance.now).mockRestore();
    }
  }

  // Pins the behaviour a world past one core relies on at 12000 creatures (ticks of 30 ms and more): it runs slower in proportion to
  // the tick cost, never faster than the set speed, with nothing owed piling up.
  it("runs a world that cannot keep up slower in proportion to its tick cost, and one that keeps up at full speed", async () => {
    const runs: { cost: number; speed: number }[] = [];
    for (const cost of [2, 5, 10, 15, 20, 30, 45, 60]) runs.push({ cost, ...(await paced(cost, 20)) });
    const dt = smallConfig().dt;
    for (const r of runs) {
      const ideal = Math.min(LIVE.speed, (dt * 1000) / r.cost); // what one core can run
      expect(r.speed).toBeGreaterThan(0.95 * ideal);
      expect(r.speed).toBeLessThanOrEqual(ideal * 1.01);
    }
    for (let i = 1; i < runs.length; i++) expect(runs[i]!.speed).toBeLessThanOrEqual(runs[i - 1]!.speed * 1.01); // no rise with cost (1%: two runs at full speed differ by timer noise, CI saw 0.1002%)
    expect(runs[0]!.speed).toBeGreaterThan(0.99 * LIVE.speed); // 2 ms ticks keep up
  });

  // Red without the cap in advance: a 10 s stall owed 900 ticks, run back to back once the ticks got cheap again.
  it("holds the catch-up to maxCatchUpS after a stall", async () => {
    const { dt } = smallConfig();
    const { ticks } = await paced(2, 2, 10_000);
    expect(ticks).toBeLessThanOrEqual(Math.ceil((2 * LIVE.speed) / dt + LIMITS.maxCatchUpS / dt + 1));
    expect(ticks).toBeGreaterThan((2 * LIVE.speed) / dt); // the owed ticks did run, up to the cap
  });

  // Ticks of 40 ms (a slice is one tick, as at 12000 creatures on a slow host): pings and admin messages are answered within about a slice.
  it("answers a viewer's ping and the admin within a bounded time while behind with slow ticks", async () => {
    const port = 62540;
    await serve(port);
    const dir = scratchDir("evolve-sync-");
    const world = grown();
    const admin = startAdmin("127.0.0.1", 62541, "tok", { eco: world.eco, whenIdle: <T>(fn: () => T): Promise<T> => Promise.resolve(fn()) }, dir, dir, {}, { pause() {}, resume() {}, paused: () => false, saveNow: async () => "", listSaves: () => [], loadSave: async () => "", stop() {}, blankName: async () => 0, renameName: async () => 0, reset: async () => "" });
    const d = driver(async () => (spin(40), 0));
    try {
      const c = client(port, grown());
      await vi.waitFor(() => expect(c.log).toContain("hello"), { timeout: 5000 });
      const lags: number[] = [];
      for (let i = 0; i < 5; i++) {
        await wait(250); // the server answers one ping per 200 ms
        const n = c.log.filter((t) => t === "pong").length;
        const t = performance.now();
        c.ws.send("ping");
        await vi.waitFor(() => expect(c.log.filter((t) => t === "pong").length).toBe(n + 1), { timeout: 5000, interval: 2 });
        lags.push(performance.now() - t);
      }
      const ws = new WebSocket("ws://127.0.0.1:62541/");
      sockets.push(ws);
      const replies: string[] = [];
      ws.on("message", (m: Buffer) => replies.push(JSON.parse(m.toString()).t));
      await new Promise((r) => ws.on("open", r));
      const t = performance.now();
      ws.send(JSON.stringify({ t: "auth", token: "tok" }));
      await vi.waitFor(() => expect(replies).toContain("authed"), { timeout: 5000, interval: 2 });
      lags.push(performance.now() - t);
      expect(Math.max(...lags)).toBeLessThan(400); // one 40 ms slice, with a wide margin for a loaded test host
    } finally {
      d.stop();
      await d.stopped;
      admin.close();
    }
  });

  // Red without the check: the tick that awaited the first start cleared the start of a world restored meanwhile, and the next tick
  // stepped the helpers before they were ready.
  it("keeps the helpers' start of a world restored while a tick waited for the previous start", async () => {
    const starts: { resolve: () => void; done: boolean }[] = [];
    const stepsBeforeReady: boolean[] = [];
    const pool = {
      helpers: 1,
      start(): Promise<void> {
        let resolve!: () => void;
        const p = new Promise<void>((r) => (resolve = r));
        const s = { resolve: () => { s.done = true; resolve(); }, done: false };
        starts.push(s);
        return p;
      },
      async step(eco: LiveWorld["eco"]): Promise<void> {
        stepsBeforeReady.push(!starts.at(-1)!.done);
        eco.step();
      },
      close(): void {},
    } as unknown as ThinkPool;
    const world = new LiveWorld(smallConfig(), null, pool);
    const saved = JSON.parse(JSON.stringify(grown().saveState()));
    const first = world.tick();
    world.restoreState(saved); // between ticks: the restore starts the helpers again
    starts[0]!.resolve();
    await first;
    const second = world.tick();
    await wait(20);
    expect(stepsBeforeReady).toEqual([]); // still waiting for the second start
    starts[1]!.resolve();
    await second;
    expect(stepsBeforeReady).toEqual([false]);
  });

  // Red without the check: the tick that awaited the helpers' start stepped the world a restore had meanwhile replaced, on this thread.
  it("skips the tick, stepping neither world, when a restore replaced the world while the tick waited for the helpers' start", async () => {
    const starts: (() => void)[] = [];
    const pool = {
      helpers: 1,
      start: (): Promise<void> => new Promise<void>((r) => starts.push(r)),
      async step(eco: LiveWorld["eco"]): Promise<void> {
        eco.step();
      },
      close(): void {},
    } as unknown as ThinkPool;
    const world = new LiveWorld(smallConfig(), null, pool);
    const old = world.eco;
    const saved = JSON.parse(JSON.stringify(grown().saveState()));
    const first = world.tick();
    world.restoreState(saved);
    const restoredAt = world.eco.tick;
    starts[0]!();
    await first;
    expect(old.tick).toBe(0); // the discarded world was not stepped
    expect(world.eco.tick).toBe(restoredAt); // nor the new one, before its helpers are ready
    starts[1]!();
    await world.tick();
    expect(world.eco.tick).toBe(restoredAt + 1);
  });
});

describe("admin load", () => {
  // Red without the handler: the rejection went unhandled (with main.ts's handler, the server would exit).
  it("answers with an error when the saved settings cannot be applied after a load", async () => {
    const world = grown();
    const dir = scratchDir("evolve-sync-");
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const flaky = { eco: world.eco, whenIdle: <T>(_fn: () => T): Promise<T> => Promise.reject(new Error("idle failed")) };
    const admin = startAdmin("127.0.0.1", 62520, "tok", flaky, dir, dir, {}, { pause() {}, resume() {}, paused: () => false, saveNow: async () => "", listSaves: () => [], loadSave: async () => "loaded x", stop() {}, blankName: async () => 0, renameName: async () => 0, reset: async () => "" });
    try {
      const ws = new WebSocket("ws://127.0.0.1:62520/");
      sockets.push(ws);
      const replies: { t: string; message?: string }[] = [];
      ws.on("message", (d: Buffer) => replies.push(JSON.parse(d.toString())));
      await new Promise((r) => ws.on("open", r));
      ws.send(JSON.stringify({ t: "auth", token: "tok" }));
      ws.send(JSON.stringify({ t: "load-save", name: "x" }));
      await vi.waitFor(() => expect(replies.map((m) => m.t)).toEqual(["authed", "error"]));
      expect(replies[1]!.message).toMatch(/idle failed/);
      await wait(50);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      admin.close();
    }
  });
});

describe("selection under the rate limit", () => {
  // Red without v.want: clicks past the select rate were dropped, and the viewer stayed on an older creature ("Loading" on the page).
  it("follows the last creature asked for, even when it was asked for past the select rate", async () => {
    const port = 62454;
    const { world } = await serve(port);
    const c = client(port, world);
    const details: number[] = [];
    c.ws.on("message", (d: Buffer, bin: boolean) => { if (bin && d[0] === MSG_DETAIL) details.push(decodeDetail(d).id); });
    await vi.waitFor(() => expect(c.log).toContain("hello"));
    const ids = world.eco.members.slice(0, 7).map((m) => m.id);
    for (const id of ids) c.ws.send(JSON.stringify({ t: "select", id })); // a burst of 4, then 3 past the rate
    await wait(1500);
    expect(details.at(-1)).toBe(ids.at(-1));
    expect(world.watchedCount).toBe(1);
  });
});

describe("page timeline", () => {
  const frame = (tick: number, ids: number[], xs: number[]) => ({
    tick, count: ids.length, ids: Uint32Array.from(ids), x: Float32Array.from(xs), y: new Float32Array(ids.length), heading: new Float32Array(ids.length),
    radius: new Float32Array(ids.length).fill(12), energyShare: new Float32Array(ids.length).fill(0.5), age: new Float32Array(ids.length).fill(100), hue: new Float32Array(ids.length), founder: new Int32Array(ids.length),
  });
  const snapshot = (tick: number, slots: number) => ({ tick, slots, kinds: new Uint8Array(slots).fill(1), x: new Float32Array(slots), y: new Float32Array(slots) });
  const detail = (tick: number) => decodeDetail(encodeDetail(tick, 1, null));

  // Red without ordered insertion: following at stride > 1, the details of later ticks arrived first and the item changes waited behind them.
  it("applies item changes at their tick even when details of later ticks came first", () => {
    const s = new LiveScene();
    s.dt = 1;
    s.push(frame(100, [1], [0]), 0);
    s.setItems(snapshot(100, 30));
    s.addDetail(detail(110));
    s.addDetail(detail(124));
    s.addDeltas([{ tick: 124, ops: Array.from({ length: 24 }, (_, k) => ({ slot: k + 1, kind: 0, x: 0, y: 0, tick: 101 + k })), events: [] }]);
    s.push(frame(124, [1], [10]), 1000); // a gap of 1000 ms: 24 ticks spread over 1200 ms (SPAN_SLACK, held to MAX_SPAN_MS)
    s.sample(1000 + 252); // tick 105
    expect(s.displayTick).toBeCloseTo(105.04, 2);
    for (let slot = 1; slot <= 5; slot++) expect(s.items.kindAt(slot)).toBe(0);
    expect(s.items.kindAt(6)).toBe(1);
  });

  // Red with the span set by the last gap alone: a frame 200 ms late after steady ones left the creature standing still while it waited.
  it("keeps creatures moving through a late frame: the motion spans a little more than the usual gap", () => {
    const s = new LiveScene();
    s.dt = 1;
    for (let k = 0; k <= 10; k++) s.push(frame(100 + k, [1], [10 * k]), 200 * k); // steady, 200 ms apart
    const x = (t: number): number => (s.sample(t), s.views.x[0]!);
    expect(x(2000 + 150)).toBeLessThan(x(2000 + 200)); // the usual gap: still moving
    expect(x(2000 + 200)).toBeLessThan(x(2000 + 250)); // the next frame is late: still moving
    expect(x(2000 + 250)).toBeLessThan(100);
    s.push(frame(111, [1], [110]), 2400); // arrives 200 ms late
    expect(x(2400)).toBeGreaterThan(99); // picks up from where it is drawn, no jump back
  });

  it("shrinks the lag back within a few frames once slow frames give way to quick ones", () => {
    const s = new LiveScene();
    s.dt = 1;
    let t = 0;
    let tick = 100;
    for (let k = 0; k < 6; k++) s.push(frame(tick++, [1], [0]), (t += 1000)); // the server sharing its upload: 1 s apart
    for (let k = 0; k < 6; k++) s.push(frame(tick++, [1], [0]), (t += 200)); // back to 5 a second
    expect((s as unknown as { span: number }).span).toBeLessThan(1.3 * 300); // within 1.5 frames of the usual 200 ms after 6 frames
  });

  // Red with a faster easing down than up: the burst pulled the usual gap down and the frames after it stopped short, a few ms each.
  it("keeps moving through steady frames after a stall and the burst of frames that follows it", () => {
    const s = new LiveScene();
    s.dt = 1;
    let t = 0;
    let tick = 100;
    for (let k = 0; k < 10; k++) s.push(frame(tick++, [1], [0]), (t += 200));
    t += 1000; // a tunnel stall
    for (let k = 0; k < 5; k++) s.push(frame(tick++, [1], [0]), (t += 5)); // the queued frames, together
    for (let k = 0; k < 8; k++) {
      s.push(frame(tick++, [1], [0]), (t += 200));
      expect((s as unknown as { span: number }).span, `frame ${k} after the burst`).toBeGreaterThanOrEqual(200);
    }
  });

  // Red without the guard: an entry far past the timeline held everything after it.
  it("does not let an entry far ahead of the timeline hold the others back", () => {
    const s = new LiveScene();
    s.dt = 1 / 30;
    const got: number[] = [];
    s.handlers = { onEvents() {}, onDetail: (d) => got.push(d.tick) };
    s.push(frame(100, [1], [0]), 0);
    s.addDetail(detail(100 + 30 * 3600));
    s.addDetail(detail(101));
    s.push(frame(101, [1], [0]), 200);
    s.sample(1000);
    expect(got).toEqual([100 + 30 * 3600, 101]);
  });

  // Red without unsigned ticks: the frame after 2^32 - 1 counted as going back, and its entries applied at once.
  it("keeps the timeline going forward when the u32 tick wraps", () => {
    const top = 2 ** 32;
    const s = new LiveScene();
    s.dt = 1;
    const got: number[] = [];
    s.handlers = { onEvents() {}, onDetail: (d) => got.push(d.tick) };
    s.push(frame(top - 10, [1], [0]), 0);
    s.addDetail(detail(4)); // tick 2^32 + 4 on the wire
    s.push(frame(14, [1], [10]), 1000);
    s.sample(1000 + 480); // tick 2^32 - 0.4 (24 ticks over 1200 ms)
    expect(s.displayTick).toBeGreaterThan(top - 10);
    expect(got).toEqual([]);
    s.sample(1000 + 780); // past 2^32 + 4
    expect(got).toEqual([4]);
    const world = { width: 2000, height: 1300 };
    const [d] = decodeDelta(deltaMessage([encodeDeltaChunk(top + 5, [{ slot: 1, kind: 0, x: 0, y: 0, tick: top - 5 }], [], world)!]), world);
    expect(d!.ops[0]!.tick).toBe(top - 5);
  });

  // Red with i32 ids: an id past 2^31 decoded negative, so it could not be found or selected.
  it("decodes creature ids as u32 and finds them in the views", () => {
    const big = 0x90000000;
    const world = { width: 2000, height: 1300 };
    const src = { count: 1, ids: [big], x: [5], y: [5], heading: [0], energy: [1], hue: [1], founder: [1], age: [1], radius: 12 };
    const f = decodeCreatures(encodeCreatures(7, src, world, 150), world);
    expect(f.ids[0]).toBe(big);
    const s = new LiveScene();
    s.push(f, 0);
    s.push({ ...f, tick: 8 }, 200);
    s.sample(400);
    expect(s.views.count).toBe(1); // matched, not a death and a birth
    expect(s.slotOf(big)).toBe(0);
  });
});

describe("page stats and history", () => {
  // Red without the clamps: a server could put -1 births, 10^12 deaths and -500% lineage shares on the page.
  it("clamps stats to sane ranges", () => {
    const s = cleanStats({
      t: "stats", tick: -3, simSeconds: 1e300, speed: -2, population: 10, births: -1, deaths: 1e12, food: 1.5, poison: 0, viewers: 1, uptimeS: -5, depth: 2,
      season: { yearMinutes: 1e300, winterFood: 7 }, best: { age: -1, children: 2 ** 40 },
      lineages: [{ founder: 0, hue: 0, pool: false, count: -5 }, { founder: 1, hue: 0, pool: false, count: 8 }, { founder: 2, hue: 0, pool: false, count: 8 }],
    } as Stats);
    expect([s.tick, s.speed, s.births, s.deaths, s.food, s.uptimeS]).toEqual([0, 0, 0, 1e9, 2, 0]);
    expect(s.simSeconds).toBeLessThanOrEqual(1e10);
    expect(s.season).toEqual({ yearMinutes: 1e6, winterFood: 1 });
    expect(s.best).toEqual({ age: 0, children: 0xffffffff, kills: 0 }); // a missing id reads 0
    expect(s.lineages!.map((l) => l.count)).toEqual([0, 8, 2]);
  });

  // Red without it: after a restart in mid-year the axis began at the year's start, most of it empty.
  it("starts the population axis at the first sample when whole years would leave it mostly empty", () => {
    const year = 2400;
    expect(historyAxis(3 * year + 1200, 3 * year + 1500, year)).toEqual({ shift: 3 * year + 1200, aligned: false });
    expect(historyAxis(3 * year + 100, 5 * year, year)).toEqual({ shift: 3 * year, aligned: true });
    expect(historyAxis(500, 900, 0)).toEqual({ shift: 500, aligned: true });
  });
});

describe("page link", () => {
  class FakeSocket {
    static OPEN = 1;
    static made = 0;
    static last: FakeSocket | null = null;
    readyState = 0; // connecting: the stale-link check leaves it alone
    binaryType = "";
    closed = false;
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      FakeSocket.made++;
      FakeSocket.last = this;
    }
    close(): void {
      this.closed = true;
      this.readyState = 3;
      this.onclose?.();
    }
    send(): void {}
  }

  // Red without it: a tab left hidden kept its viewer slot for as long as it stayed open.
  it("closes the socket after 3 minutes hidden and connects again when shown", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    try {
      let onChange = (): void => {};
      const vis = { hidden: false, addEventListener: (_t: "visibilitychange", fn: () => void) => void (onChange = fn) };
      const link = new LiveLink("ws://x", { onState() {}, onHello() {}, onCreatures() {}, onItems() {}, onDelta() {}, onDetail() {}, onGenome() {}, onStats() {}, onHistory() {} }, vis);
      link.start();
      const first = FakeSocket.last!;
      FakeSocket.made = 0;
      vis.hidden = true;
      onChange();
      vi.advanceTimersByTime(HIDDEN_CLOSE_MS - 1000);
      expect(first.closed).toBe(false);
      vi.advanceTimersByTime(2000);
      expect(first.closed).toBe(true);
      vi.advanceTimersByTime(10 * 60_000);
      expect(FakeSocket.made).toBe(0); // no reconnect while hidden
      vis.hidden = false;
      onChange();
      expect(FakeSocket.made).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
