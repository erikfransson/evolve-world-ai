import { readFileSync } from "node:fs";
import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { parseFounders } from "../../src/typescript/src/live/founders.ts";
import { playCrowd } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import { charger } from "../../src/typescript/src/sim/rl/env.ts";
import { HUNT, buildWorld, configFor, draw, dummiesOf, playWorld } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";
import type { WorldDraw } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";
import { runSelfPlay } from "../../src/typescript/src/selfPlay.ts";
import { testRng } from "./helpers.ts";

// The hunt regime: still, zero-upkeep prey and decoy dummies among the real bodies (training only).

const founder = (id: string): { plan: ReturnType<typeof charger>["plan"]; genome: Float32Array } => {
  const f = parseFounders(JSON.parse(readFileSync(new URL("../../src/typescript/public/live-founders.json", import.meta.url), "utf8"))).find((x) => x.id === id)!;
  return { plan: f.plan, genome: f.genome };
};
const seeds = [1, 2, 3, 4, 5, 6, 7, 8];

describe("hunt regime", () => {
  it("draws deterministically with prey and decoys at the HUNT shares and keeps 2 real bodies", () => {
    expect(HUNT).toEqual({ preyShare: 0.5, decoyShare: 0.2, preyEnergy: 20, decoyEnergy: 150, killEnergy: 60 });
    let prey = 0, decoys = 0, crowd = 0;
    for (let s = 1; s <= 40; s++) {
      const w = draw("hunt", s);
      expect(draw("hunt", s)).toEqual(w);
      expect(configFor(w).eco.killEnergy).toBe(HUNT.killEnergy);
      expect(w.prey!.length + w.decoys!.length).toBeLessThanOrEqual(w.crowd - 2);
      expect(new Set([...w.prey!, ...w.decoys!]).size).toBe(w.prey!.length + w.decoys!.length);
      prey += w.prey!.length; decoys += w.decoys!.length; crowd += w.crowd;
    }
    expect(prey / crowd).toBeGreaterThan(0.4);
    expect(prey / crowd).toBeLessThan(0.6);
    expect(decoys / crowd).toBeGreaterThan(0.12);
    expect(decoys / crowd).toBeLessThan(0.28);
    for (const r of ["plains", "predation"] as const) expect(draw(r, 3).prey).toBeUndefined();
    const w = draw("hunt", 3);
    expect(dummiesOf(w).map((d) => d.energy)).toEqual([...w.prey!.map(() => HUNT.preyEnergy), ...w.decoys!.map(() => HUNT.decoyEnergy)]);
    expect(dummiesOf({ ...w, crowd: 3 }).length).toBeLessThanOrEqual(1);
  });

  it("builds dummies as one last frozen group with zero genomes, no upkeep and their start energies", () => {
    const w = draw("hunt", 4);
    const d = dummiesOf(w);
    const real = w.crowd - d.length;
    const x = charger("ecosystem", 1);
    const cw = buildWorld(w, [{ name: "main", count: real, policy: 0, learner: x }]);
    expect(cw.cast.length).toBe(w.crowd);
    expect(cw.groups.map((g) => [g.name, g.count, g.policy])).toEqual([["main", real, 0], ["dummy", d.length, null]]);
    cw.cast.slice(real).forEach((m, j) => {
      expect(m.upkeep).toBe(0);
      expect(m.energy).toBe(d[j]!.energy);
      expect(Array.from(m.genome).every((v) => v === 0)).toBe(true);
    });
    expect(cw.cast.slice(0, real).every((m) => m.upkeep === undefined && m.energy === w.energy)).toBe(true);
  });

  it("dummies neither move nor change energy when no body, food or poison touches them", () => {
    const w = draw("hunt", 7); // a seed whose random start spots do not overlap (overlapping bodies push each other apart)
    const d = dummiesOf(w);
    const real = w.crowd - d.length;
    const cw = buildWorld({ ...w, poison: 0, patch: { ...w.patch, world: { ...w.patch.world, poisonDensity: 0, foodDensity: 0 }, eco: { ...w.patch.eco, foodRegrow: 0 } }, items: null }, [{ name: "main", count: real, policy: null, learner: charger("ecosystem", 0) }]);
    const eco = new Ecosystem(cw.config, null, { cast: cw.cast });
    const before = cw.cast.slice(real).map((_, j) => { const m = eco.get(real + j)!; return [m.creature.state.x, m.creature.state.y, m.creature.state.energy]; });
    for (let t = 0; t < 300; t++) eco.step();
    before.forEach((b, j) => {
      const m = eco.get(real + j);
      expect(m).toBeDefined();
      expect([m!.creature.state.x, m!.creature.state.y, m!.creature.state.energy]).toEqual(b);
    });
  });

  it("gives dummies no samples, and the rollout still has an outcome row for each", () => {
    const w = { ...draw("hunt", 6), seconds: 10 };
    const real = w.crowd - dummiesOf(w).length;
    const x = charger("ecosystem", 1);
    const sizes = layerSizes(configFor(w), x.plan);
    const policy = { theta: Float32Array.from(x.genome), critic: randomGenome([sizes[0]! + 1, 8, 1], testRng(2)), logStd: Float64Array.of(-0.5, -0.5), criticHidden: 8 };
    const r = playCrowd(buildWorld(w, [{ name: "main", count: real, policy: 0, learner: x }]), { noiseSeed: 1, policies: [policy], repeat: 3, gamma: 0.9997, lambda: 0.995 });
    expect(r.rollouts[0]!.map((b) => b.id)).toEqual(Array.from({ length: real }, (_, k) => k));
    expect(r.outcomes.length).toBe(w.crowd);
    expect(r.outcomes.slice(real).every((o) => o.group === 1)).toBe(true);
  });

  it("playWorld leaves dummies out of the stats and the round robin", () => {
    const w = draw("hunt", 6);
    const real = w.crowd - dummiesOf(w).length;
    const r = playWorld({ ...w, seconds: 10 }, [charger("ecosystem", 0)]);
    expect(r.lived.length).toBe(real);
  });

  // Known answer: all prey and decoys plus one real body. The Juggernaut rams them (a kill pays HUNT.killEnergy), the Grazer rarely does.
  it("a lone Juggernaut among dummies kills far more than a lone Grazer", () => {
    const lone = (s: number): WorldDraw => {
      const w = draw("hunt", s);
      const rest = Array.from({ length: w.crowd - 1 }, (_, k) => k + 1);
      return { ...w, seconds: 60, prey: rest.slice(0, 8), decoys: rest.slice(8) };
    };
    const jugg = founder("juggernaut"), grazer = founder("grazer");
    let kj = 0, kg = 0;
    for (const s of seeds.slice(0, 5)) { kj += playWorld(lone(s), [jugg]).kills; kg += playWorld(lone(s), [grazer]).kills; }
    expect(kj).toBeGreaterThanOrEqual(5);
    expect(kj).toBeGreaterThan(2 * kg);
  }, 60_000);

  it("selfPlay keeps dummies out of the league and the learner count", async () => {
    const r = await runSelfPlay({ rounds: 1, worlds: 2, regimes: ["hunt"], crowd: 12, seconds: 8, founders: "oracle,rammer", snapshotEvery: 1, sampleCap: 0, quiet: true });
    const log = r.logs[0]!;
    expect(Object.keys(log.opponents).filter((k) => !/^(founder:|h\d)/.test(k))).toEqual([]); // only league members, no dummies (named or not)
    expect(log.bodies).toBeLessThanOrEqual(2 * (12 - 2));
    expect(log.regimes).toEqual({ hunt: 2 });
  }, 120_000);
});
