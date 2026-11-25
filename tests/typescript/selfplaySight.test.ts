import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Brain, genomeLength, layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { growSight } from "../../src/typescript/src/sim/rl/sight.ts";
import { rayAngleOffsets, rayFeatureCount } from "../../src/typescript/src/sim/sensors.ts";
import { DEFAULT_OPTIONS, runSelfPlay, startLearner } from "../../src/typescript/src/selfPlay.ts";
import type { SelfPlayOptions } from "../../src/typescript/src/selfPlay.ts";
import { configFor, draw } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";
import type { Learner } from "../../src/typescript/src/sim/rl/env.ts";

const config = configFor(draw("plains", 1));
const dir = mkdtempSync(join(tmpdir(), "sight-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// O10's case: 8 rays over 2 rad grow to 16 over 2 x 15/7 rad, old rays become rays 4..11
const SPREAD16 = (2 * 15) / 7;
const base = (rays = 8, spread = 2, memory = 1, hidden = [16]): Learner => {
  const plan = { rayCount: rays, raySpread: spread, rayLength: 120, hiddenLayers: hidden, memoryShort: memory, memoryLong: memory };
  return { plan, genome: randomGenome(layerSizes(config, plan), createRng(7)) };
};
const outputs = (l: Learner, inputs: Float32Array[]): number[][] => {
  const sizes = layerSizes(config, l.plan);
  const b = new Brain(sizes, l.genome);
  return inputs.map((x) => { const out = new Float32Array(sizes[sizes.length - 1]!); b.forward(x, out); return Array.from(out); });
};
const stride = rayFeatureCount(config);
// the input vector of the grown brain for an old input vector: old rays at i + k, new rays at random values (their weights are 0)
const embed = (x: Float32Array, old: Learner, grown: Learner, k: number, r: ReturnType<typeof createRng>): Float32Array => {
  const out = Float32Array.from({ length: layerSizes(config, grown.plan)[0]! }, () => r.normal());
  const rayN = old.plan.rayCount * stride;
  out.set(x.subarray(0, rayN), k * stride);
  out.set(x.subarray(rayN), grown.plan.rayCount * stride);
  return out;
};

describe("growSight angles", () => {
  it("keeps every old angle as new ray i + 4 for 8 rays over 2 rad to 16 over 30/7 rad", () => {
    const g = growSight(base(), 16, SPREAD16, config);
    const a = rayAngleOffsets(base().plan);
    const b = rayAngleOffsets(g.plan);
    for (let i = 0; i < 8; i++) expect(Math.abs(a[i]! - b[i + 4]!)).toBeLessThan(1e-6);
    expect(g.plan.rayLength).toBe(120);
  });
  it("keeps one centred ray, and a full circle grown from itself", () => {
    expect(() => growSight(base(1, 1), 5, 3, config)).not.toThrow();
    expect(() => growSight(base(1, 1), 4, 3, config)).toThrow(/no new ray at that angle/);
    const circle = base(8, 2 * Math.PI);
    expect(() => growSight(circle, 8, 2 * Math.PI, config)).not.toThrow();
  });
  it("rejects fans that cannot keep the old angles with a clear error", () => {
    expect(() => growSight(base(), 16, 3, config)).toThrow(/--rays 16 --ray-spread 3.*no new ray at that angle.*spread 4\.28/);
    expect(() => growSight(base(), 15, (2 * 14) / 7, config)).toThrow(/no new ray at that angle/); // odd number of added rays
    expect(() => growSight(base(), 6, 2, config)).toThrow(/cannot shrink/);
    expect(() => growSight(base(), 16, 7, config)).toThrow(/spread/);
    expect(() => growSight(base(), 0, 2, config)).toThrow(/positive integer/);
  });
});

describe("growSight genome", () => {
  for (const [name, hidden, memory] of [["one layer", [16], 1], ["two layers, no memory", [8, 6], 0]] as const) {
    it(`keeps the outputs of a brain with ${name}, the length matches the plan, new rays have zero weights`, () => {
      const l = base(8, 2, memory, [...hidden]);
      const g = growSight(l, 16, SPREAD16, config);
      expect(g.genome.length).toBe(genomeLength(layerSizes(config, g.plan)));
      const [oi, ni, rows] = [layerSizes(config, l.plan)[0]!, layerSizes(config, g.plan)[0]!, hidden[0]!];
      for (let r = 0; r < rows; r++) for (let c = 0; c < ni; c++) {
        if (c < 4 * stride || (c >= 12 * stride && c < 16 * stride)) expect(g.genome[r * ni + c]).toBe(0);
      }
      expect(ni - oi).toBe(8 * stride);
      const rng = createRng(11);
      const xs = Array.from({ length: 200 }, () => Float32Array.from({ length: oi }, () => rng.normal()));
      const a = outputs(l, xs);
      const b = outputs(g, xs.map((x) => embed(x, l, g, 4, rng)));
      for (let i = 0; i < xs.length; i++) for (let j = 0; j < a[i]!.length; j++) expect(Math.abs(a[i]![j]! - b[i]![j]!)).toBeLessThan(1e-12);
    });
  }
  it("is deterministic, changes only the length when asked, and leaves the old learner alone", () => {
    const l = base();
    const copy = Float32Array.from(l.genome);
    const g = growSight(l, 16, SPREAD16, config, 180);
    expect(g.plan.rayLength).toBe(180);
    expect(Array.from(growSight(l, 16, SPREAD16, config, 180).genome)).toEqual(Array.from(g.genome));
    expect(Array.from(l.genome)).toEqual(Array.from(copy));
    expect(l.plan.rayCount).toBe(8);
  });
});

describe("growSight in the engine", () => {
  it("moves the creature exactly as before while the length is unchanged and the ray upkeep is zero", () => {
    const old = base(8, 2, 1, [8]);
    const g = growSight(old, 16, SPREAD16, config);
    const run = (l: Learner): number[][] => {
      const cfg = structuredClone(DEFAULT_ECO_CONFIG);
      cfg.eco.initialPopulation = 0;
      cfg.creature.rayCost = 0; // the energy input would otherwise differ by the new rays' upkeep
      const eco = new Ecosystem(cfg, null) as any;
      const res = eco.insertCreature({ genome: l.genome, plan: l.plan, x: 70, y: 60, heading: 3.4, hue: 5, name: "s" });
      if (!res.ok) throw new Error(res.reason);
      const trace: number[][] = [];
      for (let t = 0; t < 60; t++) {
        eco.step();
        const s = eco.get(res.id).creature.state;
        trace.push([s.x, s.y, s.vx, s.vy, s.turnRate]);
      }
      return trace;
    };
    const a = run(old), b = run(g);
    expect(a.flat().some((v) => v !== a[0]![0])).toBe(true);
    expect(b).toEqual(a);
  });
});

describe("selfPlay --rays", () => {
  const tiny: Partial<SelfPlayOptions> = { rounds: 2, worlds: 2, regimes: ["plains"], crowd: 6, seconds: 6, founders: "oracle,rammer", snapshotEvery: 1, sampleCap: 0, quiet: true };
  it("starts on the grown learner, resumes, and refuses a different or missing growth", async () => {
    const from = "founder:grazer";
    const g0 = startLearner(from, DEFAULT_OPTIONS.foundersFile);
    const n = g0.plan.rayCount;
    const rays = n + 2, spread = (g0.plan.raySpread * (rays - 1)) / (n - 1); // one more ray on each flank
    const state = join(dir, "state.json");
    const o = { ...tiny, from, rays, raySpread: spread, rayLength: 150, state };
    const first = await runSelfPlay({ ...o, chunk: 1e-9 });
    expect(first.learner.plan).toMatchObject({ rayCount: rays, rayLength: 150 });
    const second = await runSelfPlay(o);
    expect(second.rounds).toBe(2);
    expect(JSON.parse(readFileSync(state, "utf8")).settings).toMatchObject({ rays, rayLength: 150 });
    await expect(runSelfPlay({ ...o, rays: rays + 2, raySpread: (g0.plan.raySpread * (rays + 1)) / (n - 1) })).rejects.toThrow(/cannot resume/);
    await expect(runSelfPlay({ ...o, rayLength: 160 })).rejects.toThrow(/cannot resume/);
    await expect(runSelfPlay({ ...tiny, from, state })).rejects.toThrow(/cannot resume/);
    await expect(runSelfPlay({ ...tiny, from, rays, raySpread: spread + 0.5, state: join(dir, "x.json") })).rejects.toThrow(/no new ray at that angle/);
  }, 240_000);
});
