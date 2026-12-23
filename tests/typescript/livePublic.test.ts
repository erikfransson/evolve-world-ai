// @vitest-environment node
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import net from "node:net";
// @ts-expect-error the web tsconfig finds no types for the server's ws
import { Sender, WebSocket } from "../../server/node_modules/ws/wrapper.mjs";
import { LIMITS, MAX_POPULATION, liveConfig } from "../../server/src/config.ts";
import { SLOWEST_STRIDE, frameBudget, sendStride } from "../../server/src/budget.ts";
import { MAX_ITEM_SLOTS, MSG_CREATURES, MSG_DELTA, MSG_ITEMS, creatureFrameBytes, itemsBytes } from "../../src/typescript/src/live/protocol.ts";
import { applyTunables, tunableLimits } from "../../server/src/tunables.ts";
import { LiveWorld } from "../../server/src/liveWorld.ts";
import { AddGate } from "../../server/src/adds.ts";
import { startPublic } from "../../server/src/public.ts";
import type { PublicServer } from "../../server/src/public.ts";
import { smallConfig } from "./liveHelpers.ts";

// Test ports sit above the Linux ephemeral range (32768-60999), so a test client's own socket can never hold a server's port (EADDRINUSE).
// The public server in this process on a small world, with test limits.
type Limits = typeof LIMITS;
const servers: PublicServer[] = [];
async function serve(port: number, change: Partial<Limits> = {}, world = new LiveWorld(smallConfig(), null), trust = false): Promise<{ pub: PublicServer; world: LiveWorld }> {
  const pub = startPublic("127.0.0.1", port, world, { ...LIMITS, ...change }, new AddGate(), trust);
  servers.push(pub);
  await new Promise<void>((r) => (pub.http.listening ? r() : pub.http.once("listening", () => r())));
  return { pub, world };
}
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

interface Viewer {
  ws: WebSocket;
  texts: { t: string }[];
  binary: number; // bytes of binary frames
  kinds: Record<number, number>; // binary messages by type (their first byte)
  status: Promise<"hello" | "busy" | number>; // what the server did first: hello, busy, or refused the upgrade with an http status
  closed: Promise<number>; // the close code
}
function viewer(port: number, headers: Record<string, string> = {}): Viewer {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers });
  const v: Viewer = { ws, texts: [], binary: 0, kinds: {}, status: null!, closed: null! };
  v.status = new Promise((resolve) => {
    ws.on("unexpected-response", (_req: unknown, res: { statusCode: number }) => resolve(res.statusCode));
    ws.on("message", (d: Buffer, isBinary: boolean) => {
      if (isBinary) {
        v.kinds[d[0]!] = (v.kinds[d[0]!] ?? 0) + 1;
        return void (v.binary += d.length);
      }
      const m = JSON.parse(d.toString());
      v.texts.push(m);
      if (m.t === "hello" || m.t === "busy") resolve(m.t);
    });
  });
  v.closed = new Promise((resolve) => ws.on("close", (code: number) => resolve(code)));
  ws.on("error", () => {});
  return v;
}
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("public server: connections", () => {
  it("a reconnect loop gets at most the burst plus 10 new viewers a second, the rest refused before the upgrade", async () => {
    const port = 62411;
    const { pub } = await serve(port, { maxViewers: 1000, maxSendBytesPerSecond: 1e9 });
    // A fixed number of attempts rather than a fixed time, so a loaded machine that connects slowly still makes far more attempts
    // than the bucket lets in (the allowance below grows with the time they took).
    const attempts = 150;
    let started = 0;
    let welcomed = 0;
    let refused = 0;
    const t0 = Date.now();
    // 20 clients in a loop: connect, wait for the first answer, cut the socket, again.
    const loop = async (): Promise<void> => {
      while (started < attempts) {
        started++;
        const v = viewer(port);
        const s = await v.status;
        if (s === "hello") welcomed++;
        else if (s === 503) refused++;
        v.ws.terminate();
        await v.closed;
      }
    };
    await Promise.all(Array.from({ length: 20 }, loop));
    const elapsed = (Date.now() - t0) / 1000;
    const allowance = LIMITS.acceptBurst + Math.ceil(LIMITS.acceptsPerSecond * elapsed) + 1;
    expect(welcomed + refused).toBe(attempts); // every attempt got a hello or a 503, nothing else
    expect(welcomed).toBeLessThanOrEqual(allowance);
    expect(attempts).toBeGreaterThan(allowance); // the loop outpaced the accept rate, so the refusals below are the bucket's
    expect(refused).toBeGreaterThanOrEqual(attempts - allowance);
    await vi.waitFor(() => expect(pub.viewers()).toBe(0));
  }, 60_000);

  it("tells a viewer past the cap it is busy and cuts it off, and counts only registered viewers", async () => {
    const port = 62412;
    const { pub } = await serve(port, { maxViewers: 3 });
    const vs = [viewer(port), viewer(port), viewer(port)];
    expect(await Promise.all(vs.map((v) => v.status))).toEqual(["hello", "hello", "hello"]);
    const extra = viewer(port);
    expect(await extra.status).toBe("busy");
    expect(extra.texts[0]).not.toHaveProperty("perVisitor"); // a full world keeps the plain busy
    expect(await extra.closed).toBe(1006); // terminate, not a close handshake
    expect(pub.viewers()).toBe(3);
    vs[0]!.ws.close();
    await vi.waitFor(() => expect(pub.viewers()).toBe(2));
    expect(await viewer(port).status).toBe("hello");
  });

  it("a trusted address holds at most maxViewersPerVisitor viewers: the next is busy and cut, others still get in, close releases the count", async () => {
    const port = 62414;
    const { pub } = await serve(port, { maxViewersPerVisitor: 3 }, new LiveWorld(smallConfig(), null), true);
    const from = (ip: string): Viewer => viewer(port, { "x-forwarded-for": ip });
    const mine = [from("198.51.100.7"), from("198.51.100.7"), from("198.51.100.7")];
    expect(await Promise.all(mine.map((v) => v.status))).toEqual(["hello", "hello", "hello"]);
    const extra = from("198.51.100.7");
    expect(await extra.status).toBe("busy");
    expect(extra.texts[0]).toMatchObject({ t: "busy", perVisitor: 3 }); // says why
    expect(await extra.closed).toBe(1006);
    expect(pub.viewers()).toBe(3);
    expect(await from("198.51.100.8").status).toBe("hello"); // another address is not held back
    mine[0]!.ws.close();
    await vi.waitFor(() => expect(pub.viewers()).toBe(3));
    expect(await from("198.51.100.7").status).toBe("hello"); // the closed one's slot is free again
    for (let i = 0; i < 5; i++) expect(await from("198.51.100.7").status).toBe("busy"); // refused attempts leave no count behind
    expect(pub.viewers()).toBe(4);
  });

  // Red without the share: at 12000 creatures room() admits 9 viewers, and with the fixed cap of 20 one address took all 9.
  it("at the population cap one trusted address gets a quarter of the viewers room() admits, so others still get in", async () => {
    const port = 62546;
    const world = new LiveWorld(smallConfig(), null);
    for (let i = 0; i < 5; i++) world.eco.step();
    Object.defineProperty(world.eco, "population", { configurable: true, get: () => MAX_POPULATION }); // frames sized as at the cap
    const { pub } = await serve(port, { acceptBurst: 100 }, world, true);
    await wait(300); // the first frame sets the per-viewer size
    const admitted = Math.floor(frameBudget(LIMITS) / creatureFrameBytes(MAX_POPULATION));
    expect(admitted).toBe(9);
    const share = Math.floor(admitted / 4); // 2
    const from = (ip: string): Viewer => viewer(port, { "x-forwarded-for": ip });
    const mine: Viewer[] = [];
    for (let i = 0; i < admitted; i++) {
      mine.push(from("198.51.100.7"));
      await mine.at(-1)!.status;
    }
    expect((await Promise.all(mine.map((v) => v.status))).filter((s) => s === "hello").length).toBe(share);
    expect(mine[share]!.texts[0]).toMatchObject({ t: "busy", perVisitor: share });
    const others = Array.from({ length: admitted - share }, (_, i) => from(`198.51.100.${20 + i}`));
    expect(await Promise.all(others.map((v) => v.status))).toEqual(Array(admitted - share).fill("hello")); // the rest of the slots go to other addresses
    expect(pub.viewers()).toBe(admitted);
  });

  it("no per-address cap without a trusted address (the header is then ignored, or missing)", async () => {
    await serve(62415, { maxViewersPerVisitor: 1 }, new LiveWorld(smallConfig(), null), false);
    expect(await Promise.all([1, 2, 3].map(() => viewer(62415, { "x-forwarded-for": "198.51.100.7" }).status))).toEqual(["hello", "hello", "hello"]);
    await serve(62416, { maxViewersPerVisitor: 1 }, new LiveWorld(smallConfig(), null), true);
    expect(await Promise.all([1, 2, 3].map(() => viewer(62416).status))).toEqual(["hello", "hello", "hello"]); // header missing: only the global cap
  });

  it("closes a socket that never finishes its request headers", async () => {
    const port = 62413;
    await serve(port, { headersTimeoutMs: 1000 });
    const sock = net.connect(port, "127.0.0.1");
    sock.on("error", () => {});
    sock.resume(); // read, so the server's close arrives
    sock.write("GET / HTTP/1.1\r\nHost: x\r\n"); // and never the blank line
    const t0 = Date.now();
    await new Promise((r) => sock.on("close", r));
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  it("drops a viewer that sends nothing for idleDropMs", async () => {
    const port = 62471;
    await serve(port, { idleDropMs: 1200 });
    const v = viewer(port);
    expect(await v.status).toBe("hello");
    await Promise.race([v.closed, wait(6000).then(() => Promise.reject(new Error("not dropped")))]);
  });

  it("stops handling a client's messages once the message rate cut it off, also the rest of the same chunk", async () => {
    const port = 62472;
    const { world } = await serve(port, { maxClientMessagesPerSecond: 3, selectBurst: 100, selectsPerSecond: 100 });
    const watch = vi.spyOn(world, "watch");
    const v = viewer(port);
    expect(await v.status).toBe("hello");
    const frame = (id: number): Buffer => Buffer.concat(Sender.frame(Buffer.from(JSON.stringify({ t: "select", id })), { fin: true, rsv1: false, opcode: 1, mask: true, readOnly: false }));
    v.ws._socket.write(Buffer.concat([1, 2, 3, 4, 5, 6, 7, 8].map(frame))); // one TCP chunk, so the server parses all eight before it can close
    await v.closed;
    expect(watch.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("answers a plain http request flood past the burst by cutting the socket, not with a 426", async () => {
    const port = 62473;
    await serve(port, { plainRequestsPerSecond: 0.001, plainRequestBurst: 3 });
    const codes: (number | "cut")[] = [];
    for (let i = 0; i < 8; i++) codes.push(await fetch(`http://127.0.0.1:${port}/`).then((r) => r.status, () => "cut" as const));
    expect(codes).toEqual([426, 426, 426, "cut", "cut", "cut", "cut", "cut"]);
  });

  it("caps open sockets and closes silent ones that never send a byte, and still takes a viewer after", async () => {
    const port = 62474;
    await serve(port, { maxConnections: 5, socketIdleMs: 1500 });
    let open = 0;
    let closed = 0;
    for (let i = 0; i < 12; i++) {
      const sock = net.connect(port, "127.0.0.1");
      sock.on("error", () => {});
      sock.on("connect", () => open++);
      sock.on("close", () => closed++);
      sock.resume();
    }
    await vi.waitFor(() => expect(closed).toBeGreaterThanOrEqual(7), { timeout: 1200 }); // those past the cap, before any idle timeout
    await vi.waitFor(() => expect(closed).toBe(12), { timeout: 6000 }); // the rest by the idle timeout
    expect(open).toBeGreaterThan(0);
    expect(await viewer(port).status).toBe("hello");
  });

  it("sends the hello of a new world to every viewer, even one held back from frames", async () => {
    const port = 62414;
    const { world } = await serve(port, { maxBufferedBytes: -1 }); // every viewer counts as backed up
    const v = viewer(port);
    expect(await v.status).toBe("hello");
    world.onReseed!();
    await vi.waitFor(() => expect(v.texts.filter((m) => m.t === "hello").length).toBe(2));
  });
});

describe("public server: joins", () => {
  // Red before: every join ran a stats pass that took the due history sample, so a held viewer missed it, and 30 joins cost 30 passes.
  it("a viewer that joins and leaves, at the accept rate, never takes the history sample from an open page", async () => {
    const port = 62561;
    const world = new LiveWorld(smallConfig(), null);
    await serve(port, { statsEveryMs: 300 }, world);
    const a = viewer(port);
    await a.status;
    const samples = (): number => a.texts.filter((m) => "sample" in m).length;
    const dt = world.config.dt;
    for (let round = 1; round <= 3; round++) {
      world.eco.tick += Math.ceil(25 / dt); // a sample (every 20 simulated seconds) is due before the next stats loop
      for (let k = 0; k < 4; k++) {
        const b = viewer(port);
        expect(await b.status).toBe("hello");
        b.ws.terminate();
        await b.closed;
      }
      await vi.waitFor(() => expect(samples()).toBe(round), { timeout: 3000 });
    }
  });

  it("30 joins cost no stats pass; the joiner gets the last broadcast stats without the samples, or none before the first", async () => {
    const port = 62562;
    const world = new LiveWorld(smallConfig(), null);
    const observe = vi.spyOn(world.chronicle, "observe");
    await serve(port, { statsEveryMs: 60_000 }, world);
    let stats = 0;
    for (let i = 0; i < 30; i++) {
      const v = viewer(port);
      expect(await v.status).toBe("hello");
      stats += v.texts.filter((m) => m.t === "stats").length;
      v.ws.terminate();
      await v.closed;
    }
    expect(observe).toHaveBeenCalledTimes(0); // 30 before
    expect(stats).toBe(0); // no loop has run yet in this world
  });

  it("a joiner gets the stats the loop last sent, with the current viewer count and no samples, and none from before a reseed", async () => {
    const port = 62563;
    const world = new LiveWorld(smallConfig(), null);
    world.eco.tick += Math.ceil(25 / world.config.dt);
    await serve(port, { statsEveryMs: 300 }, world);
    const a = viewer(port);
    await a.status;
    await vi.waitFor(() => expect(a.texts.some((m) => m.t === "stats")).toBe(true));
    const b = viewer(port);
    await b.status;
    await vi.waitFor(() => expect(b.texts.some((m) => m.t === "stats")).toBe(true));
    const sb = b.texts.find((m) => m.t === "stats") as { viewers: number; sample?: number[]; lineageSample?: number[] } | undefined;
    expect(sb).toBeDefined();
    expect(sb!.viewers).toBe(2);
    expect(sb!.sample).toBeUndefined();
    expect(sb!.lineageSample).toBeUndefined();
    world.onReseed?.();
    const c = viewer(port);
    await c.status;
    expect(c.texts.some((m) => m.t === "stats")).toBe(false); // the new world's first stats come with the next loop
  });

  // Red before: the stats loop also runs with nobody watching, and its thin result (no lineages, best or depth) was cached for the first joiner.
  it("the first joiner after an idle spell gets a full stats or none, never the loop's unviewed one", async () => {
    const port = 62565;
    const world = new LiveWorld(smallConfig(), null);
    await serve(port, { statsEveryMs: 100 }, world);
    await wait(450); // several loops with no viewer
    const a = viewer(port);
    await a.status;
    await vi.waitFor(() => expect(a.texts.filter((m) => m.t === "stats").length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    for (const m of a.texts.filter((m) => m.t === "stats") as unknown as { lineages?: unknown[]; best: unknown }[]) {
      expect(m.lineages?.length).toBeGreaterThan(0);
      expect(m.best).not.toBeNull();
    }
  });

  // Red before: the cached stats carried the old name for up to a second, so a joiner after a moderation action saw it.
  it("after an admin rename or blank-name a joiner gets no cached stats, so it never sees the old name", async () => {
    const port = 62566;
    const world = new LiveWorld(smallConfig(), null);
    await serve(port, { statsEveryMs: 3000 }, world); // the next loop is seconds away, so only a stall of seconds could fail the 100 ms check below
    const a = viewer(port);
    await a.status;
    await vi.waitFor(() => expect(a.texts.some((m) => m.t === "stats")).toBe(true), { timeout: 8000 });
    for (const act of [() => world.blankName("nobody"), () => world.renameName("nobody", "someone")]) {
      await vi.waitFor(() => expect(a.texts.filter((m) => m.t === "stats").length).toBeGreaterThan(0));
      const n = a.texts.filter((m) => m.t === "stats").length;
      await vi.waitFor(() => expect(a.texts.filter((m) => m.t === "stats").length).toBe(n + 1), { timeout: 8000 }); // a fresh loop has filled the cache
      act();
      const b = viewer(port);
      await b.status;
      await wait(100); // far inside the 3 s before the next loop
      expect(b.texts.some((m) => m.t === "stats")).toBe(false);
      b.ws.terminate();
    }
  }, 30_000);

  // Red before: frameBytes was 0 until the first frame tick after a reseed, so room() admitted past what the byte budget fits.
  // No frame tick runs after the reseed (whenIdle never settles), so the result does not depend on timing.
  it("right after a reseed of a large world only as many viewers are admitted as the byte budget fits", async () => {
    const port = 62564;
    const world = new LiveWorld(smallConfig(), null);
    Object.defineProperty(world.eco, "population", { configurable: true, get: () => MAX_POPULATION });
    const { pub } = await serve(port, { acceptBurst: 100, statsEveryMs: 60_000 }, world);
    await wait(300); // a frame tick ran: the old frameBytes is that of MAX_POPULATION
    vi.spyOn(world, "whenIdle").mockImplementation(() => new Promise(() => {})); // no frame tick and no connect job from here on
    await wait(300);
    world.onReseed?.();
    const fit = Math.floor(frameBudget(LIMITS) / creatureFrameBytes(MAX_POPULATION));
    expect(fit).toBe(9);
    let busy = 0;
    for (const t of Array.from({ length: 20 }, () => viewer(port))) void t.status.then((x) => x === "busy" && busy++); // admitted ones get no hello here
    await vi.waitFor(() => expect(busy + pub.viewers()).toBe(20), { timeout: 5000 });
    expect(pub.viewers()).toBe(fit);
  });
});

describe("public server: GET /stats", () => {
  it("answers two public numbers, small and cacheable, and every other request still gets a 426", async () => {
    const port = 62418;
    await serve(port);
    const r = await fetch(`http://127.0.0.1:${port}/stats`);
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("content-type")).toBe("application/json");
    const body = await r.text();
    expect(body.length).toBeLessThan(128);
    const j = JSON.parse(body);
    expect(Object.keys(j).sort()).toEqual(["creatures", "viewers"]);
    expect(Number.isInteger(j.creatures) && Number.isInteger(j.viewers)).toBe(true);
    for (const [path, method] of [["/stats", "POST"], ["/stats?x=1", "GET"], ["/", "GET"], ["/stats/", "GET"], ["/stats", "HEAD"]] as const) {
      expect((await fetch(`http://127.0.0.1:${port}${path}`, { method })).status, `${method} ${path}`).toBe(426);
    }
  });

  it("rebuilds the numbers at most once a statsEveryMs, so a flood of requests costs no work", async () => {
    const port = 62419;
    await serve(port, { statsEveryMs: 60_000 });
    const before = await (await fetch(`http://127.0.0.1:${port}/stats`)).text();
    const v = viewer(port);
    expect(await v.status).toBe("hello");
    expect(await (await fetch(`http://127.0.0.1:${port}/stats`)).text()).toBe(before); // the viewer is not counted until the next rebuild
  });

  it("answers a 503 and keeps serving when the numbers cannot be read", async () => {
    const port = 62422;
    const { world } = await serve(port);
    const eco = world.eco;
    Object.defineProperty(world, "eco", { configurable: true, get: () => { throw new Error("mid-swap"); } });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await fetch(`http://127.0.0.1:${port}/stats`)).status).toBe(503);
    quiet.mockRestore();
    Object.defineProperty(world, "eco", { configurable: true, value: eco, writable: true });
    expect((await fetch(`http://127.0.0.1:${port}/stats`)).status).toBe(200);
  });

  it("a request flood gets at most the burst plus the rate, the rest a 503", async () => {
    const port = 62420;
    await serve(port, { statsGetsPerSecond: 1, statsGetBurst: 3 });
    const t0 = Date.now();
    const codes = await Promise.all(Array.from({ length: 40 }, async () => (await fetch(`http://127.0.0.1:${port}/stats`)).status));
    const allowance = 3 + Math.ceil((Date.now() - t0) / 1000) + 1;
    const ok = codes.filter((c) => c === 200).length;
    expect(ok + codes.filter((c) => c === 503).length).toBe(40);
    expect(ok).toBeLessThanOrEqual(allowance);
  });

  it("does not read a request body: a huge upload to /stats is cut off", async () => {
    const port = 62421;
    await serve(port);
    const sock = net.connect(port, "127.0.0.1");
    sock.on("error", () => {});
    sock.resume();
    sock.write("GET /stats HTTP/1.1\r\nHost: x\r\nContent-Length: 1000000000\r\n\r\n");
    const chunk = Buffer.alloc(64 * 1024);
    let written = 0;
    const closed = new Promise((r) => sock.on("close", r));
    const pump = setInterval(() => {
      if (!sock.destroyed && written < 50e6) written += sock.write(chunk) ? chunk.length : 0;
    }, 1);
    await closed;
    clearInterval(pump);
    expect(written).toBeLessThan(50e6); // closed long before the body was in (the reply itself may be lost to the reset)
  }, 20_000);
});

describe("public server: upload budget", () => {
  it("all viewers together stay inside the budget, and viewers past it are refused", async () => {
    const port = 62415;
    const world = new LiveWorld(smallConfig(), null);
    for (let i = 0; i < 20; i++) world.eco.step();
    const frame = world.creatureFrame().length; // per frame; item changes in this small world are a few bytes
    // Budget for frames: room for 6 viewers at the slowest rate (every 5th frame), and a small connect allowance.
    const connect = 2 * frame;
    const text = 10;
    const maxViewers = 100;
    const budget = Math.floor(6.5 * frame);
    const limits = { maxViewers, maxSendBytesPerSecond: budget + connect + maxViewers * text, connectBurstBytes: 0, connectBytesPerSecond: connect, textBytesPerViewer: text, detailBytesPerViewer: 0, acceptBurst: 100 };
    const { pub } = await serve(port, limits, world);
    await wait(300); // the first frame sets the per-viewer size
    const vs: Viewer[] = [];
    for (let i = 0; i < 12; i++) {
      vs.push(viewer(port));
      await vs.at(-1)!.status;
    }
    const outcome = await Promise.all(vs.map((v) => v.status));
    expect(outcome.filter((s) => s === "hello").length).toBe(6);
    expect(outcome.filter((s) => s !== "hello").every((s) => s === "busy")).toBe(true);
    expect(pub.viewers()).toBe(6);
    const before = vs.reduce((a, v) => a + v.binary, 0);
    const seconds = 3;
    await wait(seconds * 1000);
    const sent = vs.reduce((a, v) => a + v.binary, 0) - before;
    expect(sent).toBeLessThanOrEqual(seconds * budget * 1.15); // a frame boundary of slack
  });

  // The shipped budget as frames grow with the population: room() admits floor(frameBudget / frame) viewers, each at every 5th frame
  // (23 at 5000 creatures, 14 at 8000, 9 at 12000), and every one past that gets "busy", which the page shows as a full world.
  it("admits fewer viewers as the population grows, under the same upload budget, and tells the rest busy", async () => {
    for (const [port, population, admitted] of [[62542, 5000, 23], [62543, 8000, 14], [62544, MAX_POPULATION, 9]] as const) {
      expect(Math.floor(frameBudget(LIMITS) / creatureFrameBytes(population))).toBe(admitted);
      const world = new LiveWorld(smallConfig(), null);
      for (let i = 0; i < 5; i++) world.eco.step();
      Object.defineProperty(world.eco, "population", { configurable: true, get: () => population }); // frames sized as at this population
      const { pub } = await serve(port, { acceptBurst: 100 }, world);
      await wait(300); // the first frame sets the per-viewer size
      const vs: Viewer[] = [];
      for (let i = 0; i < admitted + 3; i++) {
        vs.push(viewer(port));
        await vs.at(-1)!.status;
      }
      const outcome = await Promise.all(vs.map((v) => v.status));
      expect(outcome.filter((s) => s === "hello").length).toBe(admitted);
      expect(outcome.slice(admitted)).toEqual(["busy", "busy", "busy"]);
      for (const v of vs) v.ws.terminate();
      expect(pub.viewers()).toBe(admitted);
    }
  }, 60_000);

  // The largest join a viewer can need at 12000 creatures (a full item set at every wire slot plus a creature frame) fits under the
  // frame-skip level and the drop level, and in one connect allowance, so a join at the cap is never skipped or dropped for its own size.
  it("keeps a join at the population cap under the per-viewer buffer limits", () => {
    const join = itemsBytes(MAX_ITEM_SLOTS, MAX_ITEM_SLOTS) + creatureFrameBytes(MAX_POPULATION);
    expect(join).toBeLessThan(LIMITS.maxBufferedBytes);
    expect(join).toBeLessThan(LIMITS.hardBufferedBytes);
    expect(LIMITS.connectBurstBytes).toBeGreaterThanOrEqual(join);
    expect(creatureFrameBytes(MAX_POPULATION)).toBe(228_009);
  });

  // Red at MAX_DELTAS 32: viewers let in at a low population stay as the frames grow, and at a stride past 32 the frame of a viewer's
  // last turn had left the delta ring, so each turn sent a full item set (connect allowance or resync share) and never a DELTA again.
  it("sends viewers at a stride between 33 and 60 item changes, not a full item set on every turn", async () => {
    const port = 62547;
    const world = new LiveWorld(smallConfig(), null);
    for (let i = 0; i < 5; i++) world.eco.step();
    let population = world.eco.population;
    Object.defineProperty(world.eco, "population", { configurable: true, get: () => population });
    const n = 10;
    const limits = { maxViewers: n, textBytesPerViewer: 0, detailBytesPerViewer: 0, maxSendBytesPerSecond: 10_000 + LIMITS.connectBytesPerSecond, acceptBurst: 100 };
    await serve(port, limits, world);
    await wait(300);
    const vs: Viewer[] = [];
    for (let i = 0; i < n; i++) {
      vs.push(viewer(port));
      expect(await vs.at(-1)!.status).toBe("hello");
    }
    await vi.waitFor(() => expect(vs.every((v) => (v.kinds[MSG_ITEMS] ?? 0) >= 1)).toBe(true)); // each got its set on connect
    population = 456; // the world grew: frames of 8.7 kB against a 10 kB/s frame budget
    const stride = sendStride(n, creatureFrameBytes(population) * (1000 / 200), 0, frameBudget({ ...LIMITS, ...limits }));
    expect(stride).toBeGreaterThan(32);
    expect(stride).toBeLessThanOrEqual(SLOWEST_STRIDE);
    await wait(400); // the next frame reads the new size
    for (const v of vs) v.kinds = {};
    await vi.waitFor(() => expect(vs.every((v) => (v.kinds[MSG_CREATURES] ?? 0) >= 1)).toBe(true), { timeout: 40_000, interval: 200 }); // a turn of every viewer, about stride / 5 s
    expect(vs.map((v) => v.kinds[MSG_ITEMS] ?? 0)).toEqual(Array(n).fill(0));
    expect(vs.every((v) => (v.kinds[MSG_DELTA] ?? 0) >= 1)).toBe(true); // the changes came with the turn's creature frame
  }, 60_000);

  it("does not send the catch-up frames on connect past the connect allowance", async () => {
    const port = 62416;
    const world = new LiveWorld(smallConfig(), null);
    for (let i = 0; i < 20; i++) world.eco.step();
    const { pub } = await serve(port, { connectBurstBytes: 0, connectBytesPerSecond: 1, acceptBurst: 100 }, world);
    await wait(300);
    const v = viewer(port);
    expect(await v.status).toBe("hello");
    await wait(20);
    expect(v.binary).toBe(0); // only text so far, the frames come with the frame loop
    expect(pub.viewers()).toBe(1);
  });
});

describe("live world", () => {
  it("holds the population to 12000: the world, the admin limit, and a restored older save", () => {
    expect(liveConfig.eco.maxPopulation).toBe(MAX_POPULATION);
    expect(MAX_POPULATION).toBe(12000);
    const world = new LiveWorld(smallConfig(), null);
    expect(tunableLimits()["eco.maxPopulation"]!.max).toBe(12000);
    expect(applyTunables(world.eco, { "eco.maxPopulation": 12001 })).toMatch(/at most 12000/);
    expect(applyTunables(world.eco, { "eco.maxPopulation": 12000 })).toBeNull();
    const old = new LiveWorld(smallConfig(), null);
    old.eco.config.eco.maxPopulation = 20_000; // the most a save may hold (ecoState MAX_CREATURES)
    world.restoreState(JSON.parse(JSON.stringify(old.saveState())));
    expect(world.config.eco.maxPopulation).toBe(12000);
  });

  // A world saved under the 5000 cap keeps it (the admin raises it), and the admin settings saved then still apply.
  it("restores a save and settings of the 5000 cap as they were", () => {
    const old = new LiveWorld(smallConfig(), null);
    old.eco.retune({ eco: { maxPopulation: 5000, birthReserve: 100, energyCap: 0 } }); // as saved before the energy cap
    for (let i = 0; i < 20; i++) old.step();
    const world = new LiveWorld(smallConfig(), null);
    world.restoreState(JSON.parse(JSON.stringify(old.saveState())));
    expect(world.config.eco.maxPopulation).toBe(5000);
    expect(world.config.eco.birthReserve).toBe(100);
    expect(world.eco.population).toBe(old.eco.population);
    expect(world.eco.birthWeightCap).toBe(old.eco.birthWeightCap);
    expect(world.config.eco.energyCap).toBe(liveConfig.eco.energyCap); // a save from before the energy cap (off in it) gets the server's
    expect(liveConfig.eco.energyCap).toBe(0); // off on Live since 0.8.0, the admin can turn it on
    expect(applyTunables(world.eco, { "eco.maxPopulation": 5000, "eco.birthReserve": 100 })).toBeNull(); // an overrides file of then
    expect(applyTunables(world.eco, { "eco.maxPopulation": 12000 })).toBeNull();
    expect(world.config.eco.maxPopulation).toBe(12000);
  });

  it("reports speed 0 while paused", async () => {
    const world = new LiveWorld(smallConfig(), null);
    for (let t = Date.now(); Date.now() - t < 1200; ) {
      world.advance();
      await wait(5);
    }
    expect(world.speed).toBeGreaterThan(0);
    world.paused = true;
    world.advance();
    expect(world.speed).toBe(0);
  });
});

describe("admin port", () => {
  it("the server exits with code 1 when the admin port is taken", async () => {
    const port = 62417;
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(port, "127.0.0.1", r));
    try {
      const script = `import { startAdmin } from ${JSON.stringify(new URL("../../server/src/admin.ts", import.meta.url).href)};
        startAdmin("127.0.0.1", ${port}, "t", { eco: null }, "/nonexistent", "/nonexistent", {}, {});
        setTimeout(() => process.exit(0), 3000);`;
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/admin port .*EADDRINUSE/);
    } finally {
      blocker.close();
    }
  });
});
