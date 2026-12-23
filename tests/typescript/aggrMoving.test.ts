import { resolve } from "node:path";
import { AGGR_DEFAULTS, playProbe, randomBrain } from "../../src/typescript/src/sim/rl/aggrProbe.ts";
import type { AggrSetup } from "../../src/typescript/src/sim/rl/aggrProbe.ts";
import { charger } from "../../src/typescript/src/sim/rl/env.ts";
import { loadLearners } from "../../src/typescript/src/learnerSpec.ts";

// Moving-target mode of the still-target probe: the targets are driven by non-attacking founder brains, their energy changes only by hits.

const FOUNDERS = resolve(import.meta.dirname, "../../src/typescript/public/live-founders.json");
const movers = ["Grazer", "Gentle Grazer", "Pathfinder"].map((n) => loadLearners(`founder:${n}`, FOUNDERS)[0]!.learner);
const stillLearner = { kind: "brain" as const, learner: charger("ecosystem", 0) }; // never moves, so it never hits anything
const moving: AggrSetup = { ...AGGR_DEFAULTS, movers };

describe("moving targets", () => {
  it("is deterministic for a seed", () => {
    const d = randomBrain(1);
    expect(playProbe(d, { ...moving, seconds: 15 }, 7001)).toEqual(playProbe(d, { ...moving, seconds: 15 }, 7001));
  });

  it("moves the targets in moving mode and not in the default", () => {
    expect(playProbe(stillLearner, moving, 7000).shift).toBeGreaterThan(50);
    expect(playProbe(stillLearner, AGGR_DEFAULTS, 7000).shift).toBe(0);
  });

  it("keeps the energy of targets that are never hit unchanged over 60 s despite thrust costs", () => {
    for (const seed of [7000, 7001]) {
      const r = playProbe(stillLearner, moving, seed);
      expect(r.drift).toBeLessThan(0.01);
      expect(r.first[0] + r.first[1]).toBe(0);
    }
  });
});
