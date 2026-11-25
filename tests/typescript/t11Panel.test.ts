import { resolve } from "node:path";
import { AGGR_DEFAULTS, SCRIPTS, playProbe, runProbe } from "../../src/typescript/src/sim/rl/aggrProbe.ts";
import { AGGR_CONFIGS, aggrSetup, formatPanel, pairedSelectivity, parsePanelArgs, runPanel } from "../../src/typescript/src/t11Panel.ts";

const FOUNDERS = resolve(import.meta.dirname, "../../src/typescript/public/live-founders.json");
const seeds = [7000, 7001, 7002, 7003];

describe("aggrProbe target energies", () => {
  it("keeps the defaults when no energy is given", () => {
    expect(AGGR_DEFAULTS.lowEnergy).toBe(22);
    expect(AGGR_DEFAULTS.fullEnergy).toBe(150);
    const a = playProbe(SCRIPTS["sensor-selective"]!, { ...AGGR_DEFAULTS, seconds: 10 }, 7000);
    expect(playProbe(SCRIPTS["sensor-selective"]!, { ...AGGR_DEFAULTS, lowEnergy: 22, fullEnergy: 150, seconds: 10 }, 7000)).toEqual(a);
  });

  it("changes what the targets look like and so the sensor script's choices", () => {
    const at = (low: number, full: number) => runProbe(SCRIPTS["sensor-selective"]!, aggrSetup({ id: "x", low, full, moving: false }, undefined), seeds).metrics;
    expect(at(22, 150).selectivity.mean).toBeGreaterThan(0.3); // seen 0.36 against 0.95, the script cuts at 0.65
    expect(at(60, 70).selectivity.mean).toBeLessThan(0.1); // both sides of the cut look alike
  });
});

describe("t11Panel", () => {
  it("parses arguments with the documented defaults and rejects unknown parts", () => {
    const a = parsePanelArgs(["a.json", "--baseline", "founder:Grazer"]);
    expect(a).toMatchObject({ learners: ["a.json"], baseline: "founder:Grazer", seeds: 256, aggrSeeds: 32, threads: 2, parts: ["founders", "validation", "transfer", "aggr"] });
    expect(() => parsePanelArgs(["a.json", "--parts", "nope"])).toThrow();
  });

  it("covers still, graded and moving probes", () => {
    expect(AGGR_CONFIGS.map((c) => c.id)).toEqual(["still 22/150", "graded 22/50", "graded 60/150", "moving 22/150"]);
    expect(aggrSetup(AGGR_CONFIGS[2], undefined)).toMatchObject({ lowEnergy: 60, fullEnergy: 150 });
    expect(aggrSetup(AGGR_CONFIGS[3], [])).toHaveProperty("movers");
    expect(aggrSetup(AGGR_CONFIGS[0], [])).not.toHaveProperty("movers");
  });

  it("pairs a learner with itself at zero and a script against random with a positive difference", () => {
    const s = (d: string) => runProbe(SCRIPTS[d]!, { ...AGGR_DEFAULTS, seconds: 15 }, seeds).rows;
    const sel = s("sensor-selective");
    expect(pairedSelectivity(sel, sel, 50)).toMatchObject({ mean: 0, lo: 0, hi: 0 });
    expect(pairedSelectivity(sel, s("sensor-nearest"), 50).mean).toBeGreaterThan(0);
  });

  it("prints the table with and without a baseline", () => {
    const m = { "founders all survival": { value: 0.71234, base: 0.6, diff: { mean: 0.11234, lo: 0.05, hi: 0.17, n: 8 } }, "aggr still 22/150 first hits": { value: 40 } };
    const t = formatPanel("x.json", "founder:Grazer", m).split("\n");
    expect(t[0]).toBe("x.json  vs founder:Grazer");
    expect(t[2]).toMatch(/^founders all survival\s+0\.712\s+0\.600\s+\+0\.112 \[\+0\.050, \+0\.170\]$/);
    expect(t[3]).toMatch(/^aggr still 22\/150 first hits\s+40\s*$/);
    expect(formatPanel("x.json", null, m).split("\n")[1]).not.toContain("base");
  });

  it("scores a founder against another end to end on a few seeds", { timeout: 120_000 }, async () => {
    const r = await runPanel({ learners: ["founder:Grazer"], baseline: "founder:Gentle Grazer", seeds: 2, aggrSeeds: 2, threads: 1, parts: ["founders", "aggr"], founders: FOUNDERS }, () => {});
    expect(r).toHaveLength(1);
    const m = r[0]!.measures;
    expect(Object.keys(m)).toContain("founders all survival");
    expect(Object.keys(m)).toContain("aggr moving 22/150 selectivity");
    expect(m["founders all survival"]!.diff).toBeDefined();
    expect(m["aggr graded 60/150 first hits"]!.base).toBeDefined();
  });
});
