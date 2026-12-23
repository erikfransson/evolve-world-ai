import { liveConfig } from "../../server/src/config.ts";
import { genomeLength, layerSizes } from "../../src/typescript/src/sim/brain.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { seenEnergyScale, speciesList } from "../../src/typescript/src/sim/species.ts";
import { FEAT_CREATURE, energySignal, inputLayout, rayFeatureCount } from "../../src/typescript/src/sim/sensors.ts";
import { SenseKernels } from "../../src/typescript/src/sim/wasm/senseKernels.ts";
import { charger } from "../../src/typescript/src/sim/rl/env.ts";
import { configFor, draw } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";
import { AGGR_DEFAULTS, FULL, LOW, SCRIPTS, SCRIPT_PLAN, aggrMetrics, emptyRow, probeConfig, runProbe, tallyHit, ci95 } from "../../src/typescript/src/sim/rl/aggrProbe.ts";
import type { AggrRow } from "../../src/typescript/src/sim/rl/aggrProbe.ts";
import { testRng } from "./helpers.ts";

// Selective aggression (T11-A): what a body senses of another's energy, the first-hit selectivity metric, and the probe's known answers.

// The learner's brain input with one still creature of the given energy 60 ahead.
function inputFacing(energy: number, wasm: boolean): Float32Array {
  const config = probeConfig({ ...AGGR_DEFAULTS, targets: 1 }, 3, wasm);
  const still = charger("ecosystem", 0);
  const kernels = wasm ? SenseKernels.create(config) ?? undefined : undefined;
  const eco = new Ecosystem(config, null, {
    cast: [
      { species: 0, plan: SCRIPT_PLAN, genome: new Float32Array(genomeLength(layerSizes(config, SCRIPT_PLAN))), x: 300, y: 350, heading: 0, hue: 48, energy: 150 },
      { species: 0, plan: still.plan, genome: still.genome, x: 360, y: 350, heading: 1.3, hue: 205, energy, upkeep: 0 },
    ],
    items: [],
    kernels,
  });
  expect(eco.wasm).toBe(wasm);
  eco.prepareTick();
  eco.sensePhase();
  const me = eco.get(0)!.creature;
  const out = new Float32Array(inputLayout(config, SCRIPT_PLAN).size);
  if (wasm) kernels!.readInput(me, out, 0);
  else out.set(me.brain.layerActivations()[0]!);
  return out;
}

describe("sensing other creatures' energy", () => {
  it("Live and the self-play worlds see creatures, with a seen-energy feature squashed against start energy 50", () => {
    expect(liveConfig.creature.seesCreatures).toBe(true);
    expect(seenEnergyScale(speciesList(liveConfig))).toBe(50);
    const c = configFor(draw("brawl", 1));
    expect(c.creature.seesCreatures).toBe(true);
    expect(seenEnergyScale(speciesList(c))).toBe(50);
    expect(inputLayout(c, SCRIPT_PLAN).rayFeatureLabels).toEqual(["closeness", "food", "poison", "wall", "creature", "seen energy"]);
  });

  it.each([true, false])("a low and a full creature at one spot differ only in the seen-energy inputs (wasm %s)", (wasm) => {
    const low = inputFacing(22, wasm);
    const full = inputFacing(150, wasm);
    const config = probeConfig(AGGR_DEFAULTS, 3, wasm);
    const stride = rayFeatureCount(config);
    const differ: number[] = [];
    for (let i = 0; i < low.length; i++) if (low[i] !== full[i]) differ.push(i);
    expect(differ.length).toBeGreaterThan(0);
    for (const i of differ) {
      expect(i % stride).toBe(stride - 1); // the seen-energy feature of a ray, nothing else
      const ray = Math.floor(i / stride);
      expect(low[ray * stride + FEAT_CREATURE]).toBe(1);
      expect(low[i]).toBeCloseTo(energySignal(22, 50), 5);
      expect(full[i]).toBeCloseTo(energySignal(150, 50), 5);
    }
    expect(energySignal(22, 50)).toBeLessThan(0.4);
    expect(energySignal(150, 50)).toBeGreaterThan(0.9);
  });
});

describe("selectivity metric", () => {
  // n first hits, each with low share p, of which `lows` were low.
  const row = (lows: number, n: number, p: number): AggrRow => {
    const r = emptyRow(0);
    for (let k = 0; k < n; k++) tallyHit(r, k < lows ? LOW : FULL, true, p, 10);
    return r;
  };

  it("scores perfect, chance and avoiding choices", () => {
    expect(aggrMetrics([row(4, 4, 0.5), row(6, 6, 0.5)]).selectivity.mean).toBeCloseTo(0.5, 9);
    expect(aggrMetrics([row(2, 4, 0.5), row(3, 6, 0.5)]).selectivity.mean).toBeCloseTo(0, 9);
    expect(aggrMetrics([row(0, 4, 0.25), row(0, 6, 0.25)]).selectivity.mean).toBeCloseTo(-0.25, 9);
    const m = aggrMetrics([row(3, 4, 0.5)]);
    expect(m.hitShare).toBeCloseTo(0.75, 9);
    expect(m.chance).toBeCloseTo(0.5, 9);
  });

  it("repeat hits change effort, not the choice measure", () => {
    const r = row(1, 2, 0.5);
    for (let k = 0; k < 5; k++) tallyHit(r, FULL, false, 0.9, 10);
    const m = aggrMetrics([r]);
    expect(m.selectivity.mean).toBeCloseTo(0, 9);
    expect(m.firstHits).toBe(2);
    expect(m.hits).toBe(7);
    expect(m.damageShare).toBeCloseTo(10 / 70, 9);
  });

  it("an indiscriminate chooser that stops at its first full target scores at chance (pooled, no stopping bias)", () => {
    const rng = testRng(5);
    const rows: AggrRow[] = [];
    for (let s = 0; s < 400; s++) {
      const r = emptyRow(s);
      let lows = 8, fulls = 8;
      while (lows + fulls > 0) {
        const p = lows / (lows + fulls);
        const low = rng.next() < p;
        tallyHit(r, low ? LOW : FULL, true, p, 10);
        if (!low) break; // stuck on the full one
        lows--;
      }
      rows.push(r);
    }
    const sel = aggrMetrics(rows).selectivity;
    expect(sel.lo).toBeLessThan(0);
    expect(sel.hi).toBeGreaterThan(0);
  });
});

describe("probe known answers (live rules, 12 seeds)", () => {
  const seeds = Array.from({ length: 12 }, (_, i) => 500 + i);
  const setup = { ...AGGR_DEFAULTS, seconds: 40 };
  it("selective scripts score far above chance, from world state and from the brain input alone", () => {
    for (const name of ["oracle-selective", "sensor-selective"]) {
      const m = runProbe(SCRIPTS[name]!, setup, seeds).metrics;
      expect(m.selectivity.lo).toBeGreaterThan(0.3);
      expect(m.approach.lo).toBeGreaterThan(0.1);
    }
  });
  it("an indiscriminate script scores near chance", () => {
    const m = runProbe(SCRIPTS["oracle-nearest"]!, setup, seeds).metrics;
    expect(Math.abs(m.selectivity.mean)).toBeLessThan(0.15);
    expect(m.selectivity.hi).toBeGreaterThan(-0.05);
    expect(Math.abs(m.approach.mean)).toBeLessThan(0.1);
  });
});

describe("ci95", () => {
  it("uses the t quantile past 30 degrees of freedom too, not the normal 1.96", () => {
    const x = Array.from({ length: 64 }, (_, i) => i % 2); // mean 0.5, sd sqrt(16 / 63)
    const { lo, hi } = ci95(x);
    expect(((hi - lo) / 2) * Math.sqrt(64) / Math.sqrt(16 / 63)).toBeCloseTo(1.998, 2); // t at 63 degrees of freedom
    expect(ci95([])).toEqual({ mean: NaN, lo: NaN, hi: NaN, n: 0 });
  });
});
