import { resolve } from "node:path";
import { crowdMetrics, playCrowd, CROWD_DEFAULTS } from "../../src/typescript/src/sim/rl/aggrCrowd.ts";
import type { CrowdSetup } from "../../src/typescript/src/sim/rl/aggrCrowd.ts";
import { charger } from "../../src/typescript/src/sim/rl/env.ts";
import { loadLearners } from "../../src/typescript/src/learnerSpec.ts";

// Crowd mode of the selective-aggression bench: a learner among moving, eating founders. Short episodes (25 s) keep the file fast.

const FOUNDERS = resolve(import.meta.dirname, "../../src/typescript/public/live-founders.json");
const founder = (n: string) => loadLearners(`founder:${n}`, FOUNDERS)[0]!.learner;
const jug = founder("juggernaut");
const others = ["Grazer", "Gentle Grazer", "Pathfinder"].map(founder);
const setup: CrowdSetup = { ...CROWD_DEFAULTS, seconds: 25 };
const seeds = [7000, 7001, 7002];

describe("crowd mode", () => {
  it("is deterministic for a seed", () => {
    expect(playCrowd(jug, others, setup, 7001)).toEqual(playCrowd(jug, others, setup, 7001));
  });

  it("counts only each target's first hit, so repeat hits add to hits but not to first hits", () => {
    const rows = seeds.map((s) => playCrowd(jug, others, setup, s));
    for (const r of rows) expect(r.first[0] + r.first[1]).toBeLessThanOrEqual(r.crowd - setup.copies);
    expect(rows.reduce((a, r) => a + r.hits, 0)).toBeGreaterThan(rows.reduce((a, r) => a + r.first[0] + r.first[1], 0));
    expect(rows.reduce((a, r) => a + r.first[1], 0)).toBeGreaterThan(5);
  });

  it("takes the chance from the alive non-learner bodies: all low gives 1 per first hit, none low gives 0", () => {
    const allLow = seeds.map((s) => playCrowd(jug, others, { ...setup, lowFrac: 100 }, s));
    for (const r of allLow) { expect(r.first[1]).toBe(0); expect(r.chance).toBeCloseTo(r.first[0], 9); }
    const noneLow = seeds.map((s) => playCrowd(jug, others, { ...setup, lowFrac: 1e-6 }, s));
    for (const r of noneLow) { expect(r.first[0]).toBe(0); expect(r.chance).toBe(0); }
    expect(crowdMetrics(allLow).chance).toBeCloseTo(1, 9);
  });

  it("does not count hits by non-learner bodies on a learner", () => {
    // a still learner among Juggernauts is rammed all the time but never closes on anyone
    const still = charger("ecosystem", 0);
    const rows = seeds.map((s) => playCrowd(still, [jug], setup, s));
    expect(rows.reduce((a, r) => a + r.hits, 0)).toBe(0);
    expect(rows.reduce((a, r) => a + r.first[0] + r.first[1], 0)).toBe(0);
  });

  it("scores the Juggernaut as a hitter", () => {
    const m = crowdMetrics(seeds.map((s) => playCrowd(jug, others, setup, s)));
    expect(m.firstHits).toBeGreaterThan(10);
    expect(Number.isFinite(m.selectivity.mean)).toBe(true);
  });
});
