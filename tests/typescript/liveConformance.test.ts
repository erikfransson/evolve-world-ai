// @vitest-environment node
// Every message the real server builds, through the page's cleaners: the cleaned value must equal what the server sent.
// A field the server sends and the cleaner drops, or a value the cleaner clamps, fails here.
import { readFileSync } from "node:fs";
// @ts-expect-error the web tsconfig finds no types for the server's ws
import { WebSocket } from "../../server/node_modules/ws/wrapper.mjs";
import { LIMITS } from "../../server/src/config.ts";
import { LiveWorld } from "../../server/src/liveWorld.ts";
import { FRAME_MS, startPublic } from "../../server/src/public.ts";
import type { PublicServer } from "../../server/src/public.ts";
import { cleanHello, cleanHistory, cleanStats } from "../../src/typescript/src/live/connection.ts";
import { cleanAddRules } from "../../src/typescript/src/live/add.ts";
import { cleanMap } from "../../src/typescript/src/live/mapInfo.ts";
import { decodeDetail } from "../../src/typescript/src/live/detail.ts";
import { FRAME_HZ, LINEAGE_TOP, LINEAGE_FIELDS, MAX_RECORDS, MSG_DETAIL, RECORD_BOARDS } from "../../src/typescript/src/live/protocol.ts";
import type { Hello, History, Stats, WireRecord } from "../../src/typescript/src/live/protocol.ts";
import { LINEAGE_TOP as WORKER_LINEAGE_TOP } from "../../src/typescript/src/worker/ecoProtocol.ts";
import { MAX_RAYS } from "../../src/typescript/src/sim/wasm/senser.ts";
import { PLAN_LIMITS } from "../../src/typescript/src/sim/rl/validate.ts";
import { smallConfig } from "./liveHelpers.ts";

const wire = <T>(m: T): T => JSON.parse(JSON.stringify(m)) as T; // what a viewer parses

let world: LiveWorld;
let pub: PublicServer;
let ws: InstanceType<typeof WebSocket>;
const texts: { t: string }[] = [];
const details: Buffer[] = [];

beforeAll(async () => {
  world = new LiveWorld(smallConfig(), null);
  for (let i = 0; i < 120; i++) world.step(); // some life: ages, a lineage sample, records
  pub = startPublic("127.0.0.1", 0, world, { ...LIMITS });
  await new Promise<void>((r) => (pub.http.listening ? r() : pub.http.once("listening", () => r())));
  const port = (pub.http.address() as { port: number }).port;
  // An earlier viewer until the 1 Hz stats loop has served it once: a joiner gets the last stats and history that loop made, and there are none in a new world's first second.
  const early = new WebSocket(`ws://127.0.0.1:${port}/`);
  const served = new Promise<void>((r, fail) => {
    early.on("error", fail);
    early.on("message", (d: Buffer, bin: boolean) => { if (!bin && JSON.parse(d.toString()).t === "stats") r(); });
  });
  await served;
  ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  ws.on("error", () => {});
  ws.on("message", (d: Buffer, bin: boolean) => {
    if (!bin) texts.push(JSON.parse(d.toString()));
    else if (d[0] === MSG_DETAIL) details.push(d);
  });
  await vi.waitFor(() => expect(texts.some((m) => m.t === "history")).toBe(true), { timeout: 10_000 });
  ws.send(JSON.stringify({ t: "select", id: world.eco.members[0]!.id }));
  await vi.waitFor(() => expect(details.length).toBeGreaterThan(0), { timeout: 10_000 });
  early.terminate();
}, 30_000);
afterAll(() => {
  ws?.terminate();
  pub?.close();
  world?.close();
});

const first = <T extends { t: string }>(t: string): T => texts.find((m) => m.t === t) as T;

describe("page cleaners against the real server", () => {
  it("hello", () => {
    const h = first<Hello>("hello");
    expect(h.summary.killEnergy).toBeDefined();
    expect(cleanHello(h)).toEqual(h);
  });

  it("every top-level hello field the page reads is sent, with its type", () => {
    const h = first<Hello>("hello"); // cleanHello spreads the top level, so the equality above cannot see a missing field
    for (const k of ["version", "radius", "itemRadius", "fullEnergy", "frameHz", "dt", "itemSlots", "maxViewers"] as const) expect(typeof h[k], k).toBe("number");
    expect(typeof h.world.width).toBe("number");
    expect(typeof h.world.height).toBe("number");
    expect(typeof h.serverVersion).toBe("string");
    const s = h.summary;
    for (const k of ["initialPopulation", "maxPopulation", "killEnergy", "foodEnergy", "poisonDamage"] as const) expect(typeof s[k], k).toBe("number");
    expect(typeof s.collisionDamage).toBe("boolean");
    expect(typeof s.seasons).toBe("boolean");
    const c = cleanHello(h)!;
    expect(c.summary).toEqual(s);
    expect(c.world).toEqual(h.world);
  });

  it("an unseeded world sends seedCopies in the hello summary", () => {
    const cfg = smallConfig();
    cfg.eco.initialPopulation = 0;
    const w = new LiveWorld(cfg, null);
    try {
      const h = wire(w.hello(10));
      expect(typeof h.summary.seedCopies).toBe("number");
      expect(cleanHello(h)).toEqual(h);
    } finally {
      w.close();
    }
  });

  it("the add rules and the map inside the hello", () => {
    const h = first<Hello>("hello");
    expect(h.add).not.toBeNull();
    expect(cleanAddRules(h.add)).toEqual(h.add);
    expect(cleanMap(h.map)).toEqual(h.map);
  });

  it("history", () => {
    const h = first<History>("history");
    expect(h.samples.length).toBeGreaterThan(0);
    expect(cleanHistory(h)).toEqual(h);
  });

  it("the stats a viewer gets on joining", () => {
    const s = first<Stats>("stats");
    expect(cleanStats(s)).toEqual(s);
  });

  it("stats with samples, lineages, lineage sample and records", () => {
    world.chronicle.reset(world.eco); // a new history: the sample and the lineage sample are due at once
    const s = wire(world.stats(1, true));
    expect(s.sample?.length).toBeGreaterThan(0);
    expect(s.lineageSample?.length).toBe(LINEAGE_FIELDS);
    expect(s.lineages?.length).toBeGreaterThan(0);
    expect(s.records?.length).toBeGreaterThan(0); // boards with no entry yet are left out
    expect(s.records!.length).toBeLessThanOrEqual(RECORD_BOARDS.length);
    expect(s.records!.some((r) => r.entries.length > 0)).toBe(true);
    expect(cleanStats(s)).toEqual(s);
  });

  it("stats send every field the page reads, with its type", () => {
    const s = wire(world.stats(1, true));
    for (const k of ["tick", "simSeconds", "speed", "population", "births", "deaths", "lived", "kills", "food", "poison", "viewers", "uptimeS", "depth"] as const) expect(typeof s[k], k).toBe("number");
    expect(s.best).not.toBeNull();
    for (const k of ["age", "children", "kills"] as const) expect(typeof s.best![k], k).toBe("number");
    const c = cleanStats(s);
    expect(c.lived).toBe(s.lived);
    expect(c.kills).toBe(s.kills);
    const l = s.lineages![0]!;
    for (const k of ["founder", "hue", "count"] as const) expect(typeof l[k], k).toBe("number");
    expect(typeof l.pool).toBe("boolean");
    const e = s.records!.find((r) => r.entries.length)!.entries[0]!;
    for (const k of ["id", "hue", "value", "from", "to"] as const) expect(typeof e[k], k).toBe("number");
    expect(typeof e.alive).toBe("boolean");
    expect(Object.keys(e.plan).sort()).toEqual(["hiddenLayers", "memoryLong", "memoryShort", "rayCount", "rayLength", "raySpread"]);
  });

  it("the history's lineage list holds a sample once one is taken", () => {
    world.chronicle.reset(world.eco);
    world.stats(1, false); // takes the lineage sample
    const h = wire(JSON.parse(world.chronicle.history()) as History);
    expect(h.lineage.length).toBe(LINEAGE_FIELDS);
    expect(h.samples.length).toBeGreaterThan(0);
    expect(cleanHistory(h)).toEqual(h);
  });

  it("stats without the sample fields and without records", () => {
    const s = wire(world.stats(1, false));
    expect(s.sample).toBeUndefined();
    expect(s.lineageSample).toBeUndefined();
    expect(s.records).toBeUndefined();
    expect(s.lineages?.length).toBeGreaterThan(0);
    expect(cleanStats(s)).toEqual(s);
  });

  it("stats of a world nobody views", () => {
    const s = wire(world.stats(0, false));
    expect(cleanStats(s)).toEqual(s);
  });

  it("detail decodes to the world's own values", () => {
    const d = decodeDetail(details[0]!);
    const m = world.eco.get(d.id)!;
    expect(m).toBeDefined();
    expect(d.details.alive).toBe(true);
    const p = m.creature.plan; // the wire holds float32
    expect(d.details.plan).toEqual({ ...p, raySpread: Math.fround(p.raySpread), rayLength: Math.fround(p.rayLength) });
    expect(d.details.hue).toBeCloseTo(m.hue, 0);
    expect(d.details.children).toBe(m.children);
  });
});

describe("constants written on both sides", () => {
  it("the frame period", () => {
    expect(1000 / FRAME_MS).toBe(FRAME_HZ);
    expect(first<Hello>("hello").frameHz).toBe(FRAME_HZ);
  });

  it("the lineage top count", () => {
    expect(WORKER_LINEAGE_TOP).toBe(LINEAGE_TOP);
    expect(LINEAGE_FIELDS).toBe(2 + 3 * LINEAGE_TOP);
  });

  it("the ray maximum: the engine's kernel limit is at least the plan limit", () => {
    expect(MAX_RAYS).toBeGreaterThanOrEqual(PLAN_LIMITS.rayCount[1]);
    const copy = readFileSync(new URL("../../src/typescript/src/sim/ecoState.ts", import.meta.url), "utf8").match(/^const MAX_RAYS = (\d+);/m);
    expect(Number(copy?.[1])).toBe(MAX_RAYS); // ecoState.ts keeps its own copy
  });

  it("record limits: cleanRecord keeps what PLAN_LIMITS allow and drops what they refuse", () => {
    const L = PLAN_LIMITS;
    const rec = (plan: Record<string, unknown>): WireRecord => ({ id: 1, hue: 10, value: 5, from: 0, to: 9, alive: true, plan: { rayCount: L.rayCount[1], raySpread: L.raySpread[1], rayLength: L.rayLength[1], hiddenLayers: Array(L.layers[1]).fill(L.neurons[1]), memoryShort: L.memory[1], memoryLong: L.memory[1], ...plan } as WireRecord["plan"] });
    const clean = (r: WireRecord): WireRecord[] => cleanStats({ ...wire(world.stats(1, false)), records: [{ board: "age", entries: [r] }] }).records![0]!.entries;
    const top = rec({});
    const low = rec({ rayCount: L.rayCount[0], raySpread: L.raySpread[0], rayLength: L.rayLength[0], hiddenLayers: [L.neurons[0]], memoryShort: L.memory[0], memoryLong: L.memory[0] });
    expect(clean(top)).toEqual([top]);
    expect(clean(low)).toEqual([low]);
    expect(clean(rec({ rayCount: L.rayCount[1] + 1 }))).toEqual([]);
    expect(clean(rec({ hiddenLayers: Array(L.layers[1] + 1).fill(1) }))).toEqual([]);
    expect(clean(rec({ hiddenLayers: [L.neurons[1] + 1] }))).toEqual([]);
    expect(clean(rec({ memoryShort: L.memory[1] + 1 }))[0]!.plan.memoryShort).toBe(L.memory[1]);
    expect(clean(rec({ rayLength: L.rayLength[1] + 1 }))[0]!.plan.rayLength).toBe(L.rayLength[1]);
  });

  it("the records per board", () => {
    const s = wire(world.stats(1, true));
    for (const r of s.records!) expect(r.entries.length).toBeLessThanOrEqual(MAX_RECORDS);
  });
});
