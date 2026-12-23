import {
  addFixed, ancestorMatrix, createLeague, cyclingIndex, drawOpponent, drawWorld, forgettingIndex, historyIds, loadLeague, memberById, pairW,
  pfspWeight, recordUpdates, recordWorld, saveLeague, setTrained, standings, type League,
} from "../../src/typescript/src/sim/rl/league.ts";
import type { Learner } from "../../src/typescript/src/sim/rl/env.ts";

const learner = (v: number): Learner => ({ plan: { rayCount: 3, raySpread: 1, rayLength: 100, hiddenLayers: [4], memoryShort: 0, memoryLong: 0 }, genome: new Float32Array([v, v + 1, v + 2]) });
const lcg = (seed: number) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);

function build(cfg = {}): League {
  const l = createLeague({ snapshotEvery: 10, historyCap: 4, keepOldest: 2, ...cfg });
  setTrained(l, "main", learner(0));
  addFixed(l, "f1", "founder", learner(1));
  addFixed(l, "f2", "founder", learner(2));
  addFixed(l, "e1", "evolved", learner(3));
  return l;
}
const mainBeats = (id: string, life = 10) => [{ member: "main", life }, { member: id, life: 1 }];

describe("PFSP", () => {
  it("weights (1-w)^2, 0.5 unknown, floored", () => {
    const l = build();
    expect(pfspWeight(l, "f1")).toBeCloseTo(0.25, 12);
    recordWorld(l, mainBeats("f1"));
    expect(pfspWeight(l, "f1")).toBe(l.config.weightFloor);
    recordWorld(l, [{ member: "main", life: 1 }, { member: "f2", life: 5 }]);
    expect(pfspWeight(l, "f2")).toBe(1);
  });
  it("draws hard opponents far more often than beaten ones", () => {
    const l = build({ pfspShare: 1, uniformHistoryShare: 0 });
    recordWorld(l, mainBeats("f1"));
    recordWorld(l, [{ member: "main", life: 1 }, { member: "f2", life: 5 }]);
    const rng = lcg(1);
    const n: Record<string, number> = {};
    for (let i = 0; i < 4000; i++) { const o = drawOpponent(l, rng) ?? "none"; n[o] = (n[o] ?? 0) + 1; }
    expect((n.f2 ?? 0)).toBeGreaterThan(5 * (n.f1 ?? 1));
  });
});

describe("payoff EMA", () => {
  it("ties count half, both directions, EMA moves toward new outcomes", () => {
    const l = build({ emaWorlds: 2 });
    recordWorld(l, [{ member: "main", life: 3 }, { member: "f1", life: 3 }]);
    expect(pairW(l, "main", "f1")).toBe(0.5);
    recordWorld(l, mainBeats("f1"));
    expect(pairW(l, "main", "f1")).toBeCloseTo(0.75, 12);
    expect(pairW(l, "f1", "main")).toBeCloseTo(0.25, 12);
  });
  it("ignores non-finite lives and unknown members", () => {
    const l = build();
    recordWorld(l, [{ member: "main", life: NaN }, { member: "f1", life: 1 }, { member: "nope", life: 1 }]);
    expect(l.payoff.size).toBe(0);
  });
});

describe("snapshots", () => {
  it("cadence: one snapshot per snapshotEvery main updates, also across large steps", () => {
    const l = build();
    const ev = [] as (string | null)[];
    for (let i = 0; i < 25; i++) ev.push(recordUpdates(l, "main", 1, learner(i)).snapshot);
    expect(ev.filter(Boolean)).toEqual(["h10", "h20"]);
    recordUpdates(l, "main", 25, learner(99));
    expect(historyIds(l)).toEqual(["h10", "h20", "h50"]);
  });
  it("snapshot is a copy", () => {
    const l = build();
    const g = learner(7);
    recordUpdates(l, "main", 10, g);
    g.genome[0] = -1;
    expect((memberById(l, "h10")?.learner as Learner).genome[0]).toBe(7);
  });
  it("when full drops the one main beats most, keeps the oldest two", () => {
    const l = build();
    for (let i = 0; i < 4; i++) recordUpdates(l, "main", 10, learner(i));
    expect(historyIds(l)).toEqual(["h10", "h20", "h30", "h40"]);
    recordWorld(l, mainBeats("h10")); // oldest, beaten most, but protected
    recordWorld(l, mainBeats("h30"));
    recordWorld(l, [{ member: "main", life: 1 }, { member: "h20", life: 5 }]);
    const ev = recordUpdates(l, "main", 10, learner(9));
    expect(ev.dropped).toBe("h30");
    expect(historyIds(l)).toEqual(["h10", "h20", "h40", "h50"]);
    expect(pairW(l, "main", "h30")).toBeNull();
  });
  it("throws without a learner, before touching state", () => {
    const l = createLeague({ snapshotEvery: 1 });
    expect(() => recordUpdates(l, "main", 1, undefined as unknown as Learner)).toThrow(/needs a learner/);
    expect(l.mainUpdates).toBe(0);
  });
  it("rejects a count that is not a positive integer", () => {
    const l = build();
    for (const c of [NaN, 0, -1, 1.5, Infinity]) expect(() => recordUpdates(l, "main", c, learner(1))).toThrow(/positive integer/);
    expect(l.mainUpdates).toBe(0);
  });
});

describe("exploiter reset (not wired into training yet)", () => {
  it("resets by age to the newest snapshot and clears its record", () => {
    const l = build({ exploiterResetEvery: 5, exploiterWinUpdates: 1000 });
    recordUpdates(l, "main", 10, learner(5));
    recordWorld(l, [{ member: "exploiter", life: 5 }, { member: "main", life: 1 }]);
    expect(recordUpdates(l, "exploiter", 4, learner(50)).exploiterReset).toBeNull();
    expect(recordUpdates(l, "exploiter", 1, learner(51)).exploiterReset).toBe("age");
    expect((memberById(l, "exploiter")?.learner as Learner).genome[0]).toBe(5);
    expect(pairW(l, "exploiter", "main")).toBeNull();
    expect(l.exploiterUpdates).toBe(0);
    expect(l.resets).toBe(1);
  });
  it("resets when win rate stays above the limit, and a dip restarts the run", () => {
    const l = build({ exploiterWinUpdates: 6 });
    recordWorld(l, [{ member: "exploiter", life: 5 }, { member: "main", life: 1 }]);
    expect(recordUpdates(l, "exploiter", 5, learner(50)).exploiterReset).toBeNull();
    recordWorld(l, [{ member: "exploiter", life: 0 }, { member: "main", life: 1 }, { member: "x", life: 1 }]);
    for (let i = 0; i < 400; i++) recordWorld(l, [{ member: "exploiter", life: 0 }, { member: "main", life: 1 }]);
    expect(recordUpdates(l, "exploiter", 5, learner(50)).exploiterReset).toBeNull();
    expect(l.exploiterHighRun).toBe(0);
    for (let i = 0; i < 1000; i++) recordWorld(l, [{ member: "exploiter", life: 5 }, { member: "main", life: 1 }]);
    expect(recordUpdates(l, "exploiter", 6, learner(50)).exploiterReset).toBe("winrate");
  });
});

describe("matchmaking", () => {
  it("is deterministic given the rng and sane", () => {
    const l = build();
    for (let i = 0; i < 3; i++) recordUpdates(l, "main", 10, learner(i));
    const run = () => { const r = lcg(42); return Array.from({ length: 50 }, () => drawWorld(l, r)); };
    expect(run()).toEqual(run());
    for (const w of run()) {
      expect(w.kind).toBe("main"); // no exploiter learner, so no x worlds
      expect(w.selfShare).toBeGreaterThanOrEqual(0.4);
      expect(w.selfShare).toBeLessThanOrEqual(0.5);
      expect(w.opponents.length).toBeGreaterThanOrEqual(1);
      expect(w.opponents.length).toBeLessThanOrEqual(3);
      for (const o of w.opponents) expect(memberById(l, o)).toBeDefined();
    }
  });
  it("x worlds only with an exploiter learner, near the configured share", () => {
    const l = build();
    const r0 = lcg(1);
    expect(Array.from({ length: 200 }, () => drawWorld(l, r0)).every((w) => w.kind === "main")).toBe(true);
    const l2 = build();
    setTrained(l2, "exploiter", learner(100));
    const r = lcg(3);
    const x = Array.from({ length: 2000 }, () => drawWorld(l2, r)).filter((w) => w.kind === "x").length;
    expect(x / 2000).toBeGreaterThan(0.2);
    expect(x / 2000).toBeLessThan(0.3);
  });
});

describe("diagnostics", () => {
  it("ancestor matrix, forgetting and cycling", () => {
    const l = build({ historyCap: 8 });
    for (let i = 0; i < 3; i++) recordUpdates(l, "main", 10, learner(i));
    expect(ancestorMatrix(l).ids).toEqual(["h10", "h20", "h30", "main"]);
    recordWorld(l, mainBeats("h10"));
    recordWorld(l, [{ member: "main", life: 1 }, { member: "h20", life: 9 }]);
    expect(forgettingIndex(l)).toEqual({ index: 0.5, lost: ["h20"] });
    const m = ancestorMatrix(l);
    expect(m.w[3][0]).toBe(1);
    expect(m.w[0][3]).toBe(0);
    // rock-paper-scissors among f1, f2, e1
    const win = (a: string, b: string) => recordWorld(l, [{ member: a, life: 9 }, { member: b, life: 1 }]);
    win("f1", "f2"); win("f2", "e1"); win("e1", "f1");
    expect(cyclingIndex(l)).toMatchObject({ triples: 1, cycles: 1 });
    expect(standings(l).find((s) => s.id === "f1")?.w).toBe(0.5);
  });
});

describe("save and load", () => {
  it("round trips through JSON", () => {
    const l = build();
    for (let i = 0; i < 3; i++) recordUpdates(l, "main", 10, learner(i));
    recordWorld(l, mainBeats("f1"));
    recordWorld(l, [{ member: "h10", life: 4 }, { member: "e1", life: 2 }]);
    recordUpdates(l, "exploiter", 3, learner(60));
    const s = JSON.parse(JSON.stringify(saveLeague(l)));
    const l2 = loadLeague(s);
    expect(saveLeague(l2)).toEqual(s);
    expect(pairW(l2, "f1", "main")).toBe(0);
    const r1 = lcg(5), r2 = lcg(5);
    expect(Array.from({ length: 30 }, () => drawWorld(l, r1))).toEqual(Array.from({ length: 30 }, () => drawWorld(l2, r2)));
    expect((memberById(l2, "h10")?.learner as Learner).genome).toBeInstanceOf(Float32Array);
  });
  it("rejects bad input", () => {
    const good = () => JSON.parse(JSON.stringify(saveLeague(build())));
    const cases: [string, (s: any) => void][] = [
      ["not object", () => {}],
      ["version", (s) => { s.version = 2; }],
      ["nan genome", (s) => { s.members[2].genome[0] = null; }],
      ["empty genome", (s) => { s.members[2].genome = []; }],
      ["huge genome", (s) => { s.members[2].genome = new Array(1_000_001).fill(0); }],
      ["no plan", (s) => { s.members[2].plan = null; }],
      ["founder without learner", (s) => { s.members[2].genome = null; s.members[2].plan = null; }],
      ["dup id", (s) => { s.members[3].id = "f1"; }],
      ["bad role", (s) => { s.members[2].role = "boss"; }],
      ["two mains", (s) => { s.members[2].role = "main"; }],
      ["payoff unknown member", (s) => { s.payoff = [{ a: "main", b: "zz", w: 0.5, n: 1 }]; }],
      ["payoff w", (s) => { s.payoff = [{ a: "main", b: "f1", w: 1.5, n: 1 }]; }],
      ["payoff dup", (s) => { s.payoff = [{ a: "main", b: "f1", w: 0.5, n: 1 }, { a: "f1", b: "main", w: 0.5, n: 1 }]; }],
      ["negative counter", (s) => { s.mainUpdates = -1; }],
      ["config share", (s) => { s.config.pfspShare = 0.9; s.config.uniformHistoryShare = 0.9; }],
      ["config missing", (s) => { delete s.config.snapshotEvery; }],
      ["history above cap", (s) => { s.config.historyCap = 3; s.config.keepOldest = 1; for (let i = 0; i < 4; i++) s.members.push({ ...s.members[2], id: `h${i}`, born: i, role: "history" }); s.mainUpdates = 10; }],
      ["exploiter with other id", (s) => { s.members[1].id = "x"; }],
      ["founder named main", (s) => { s.members[2].id = "main"; }],
      ["history id not h<born>", (s) => { Object.assign(s.members[2], { role: "history", id: "h5", born: 6 }); s.mainUpdates = 10; }],
      ["history born after mainUpdates", (s) => { Object.assign(s.members[2], { role: "history", id: "h50", born: 50 }); }],
      ["plan out of range", (s) => { s.members[2].plan.rayCount = 99; }],
      ["hiddenLayers not integers", (s) => { s.members[2].plan.hiddenLayers = [2.5]; }],
      ["hiddenLayers too wide", (s) => { s.members[2].plan.hiddenLayers = [64]; }],
      ["too many floats in total", (s) => { for (const m of s.members) { m.plan ??= s.members[0].plan; m.genome = new Array(900_000).fill(0); } }],
    ];
    expect(() => loadLeague(null)).toThrow(/league state/);
    for (const [name, mut] of cases.slice(1)) {
      const s = good();
      mut(s);
      expect(() => loadLeague(s), name).toThrow(/league state/);
    }
    expect(() => loadLeague(good())).not.toThrow();
  });
  it("checks genome length against the engine when given the count", () => {
    const s = JSON.parse(JSON.stringify(saveLeague(build())));
    expect(() => loadLeague(s, () => 3)).not.toThrow();
    expect(() => loadLeague(s, () => 4)).toThrow(/needs 4/);
  });
  it("refuses to save a non-finite genome", () => {
    const l = build();
    (memberById(l, "f1")?.learner as Learner).genome[1] = NaN;
    expect(() => saveLeague(l)).toThrow(/non-finite/);
  });
});

describe("empty pools", () => {
  it("returns null with nobody to draw and drops the group", () => {
    const l = createLeague();
    expect(drawOpponent(l, lcg(1))).toBeNull();
    setTrained(l, "exploiter", learner(1));
    const r = lcg(2);
    for (let i = 0; i < 50; i++) expect(drawWorld(l, r).opponents).not.toContain("main");
  });
  it("without founders or evolved the uniform branch falls back to PFSP, not to history only", () => {
    const l = createLeague({ snapshotEvery: 1, historyCap: 3, keepOldest: 1, pfspShare: 0, uniformHistoryShare: 0 });
    setTrained(l, "main", learner(0));
    setTrained(l, "exploiter", learner(1));
    recordUpdates(l, "main", 1, learner(0));
    const r = lcg(9);
    const seen = new Set<string | null>();
    for (let i = 0; i < 200; i++) seen.add(drawOpponent(l, r));
    expect(seen).toEqual(new Set(["h1", "exploiter"]));
  });
});
