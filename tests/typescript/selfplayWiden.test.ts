import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Brain, genomeLength, layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { widenLearner } from "../../src/typescript/src/sim/rl/widen.ts";
import { DEFAULT_OPTIONS, runSelfPlay, startLearner } from "../../src/typescript/src/selfPlay.ts";
import type { SelfPlayOptions } from "../../src/typescript/src/selfPlay.ts";
import { configFor, draw } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";
import type { Learner } from "../../src/typescript/src/sim/rl/env.ts";

const config = configFor(draw("plains", 1));
const dir = mkdtempSync(join(tmpdir(), "widen-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const base = (hidden: number[], memory = 0): Learner => {
  const plan = { rayCount: 5, raySpread: 2, rayLength: 100, hiddenLayers: hidden, memoryShort: memory, memoryLong: memory };
  return { plan, genome: randomGenome(layerSizes(config, plan), createRng(7)) };
};
const outputs = (l: Learner, inputs: Float32Array[]): number[][] => {
  const sizes = layerSizes(config, l.plan);
  const b = new Brain(sizes, l.genome);
  return inputs.map((x) => { const out = new Float32Array(sizes[sizes.length - 1]!); b.forward(x, out); return Array.from(out); });
};
const randomInputs = (n: number, k: number): Float32Array[] => { const r = createRng(11); return Array.from({ length: k }, () => Float32Array.from({ length: n }, () => r.normal())); };

describe("widenLearner", () => {
  for (const [name, hidden, memory] of [["one layer", [16], 0], ["two layers with memory", [8, 6], 2]] as const) {
    it(`keeps the outputs of a brain with ${name}`, () => {
      const l = base([...hidden], memory);
      const w = widenLearner(l, 32, config, 3);
      expect(w.plan.hiddenLayers).toEqual(hidden.map(() => 32));
      expect(w.genome.length).toBe(genomeLength(layerSizes(config, w.plan)));
      const xs = randomInputs(layerSizes(config, l.plan)[0]!, 200);
      const a = outputs(l, xs);
      const b = outputs(w, xs);
      for (let i = 0; i < xs.length; i++) for (let j = 0; j < a[i]!.length; j++) expect(Math.abs(a[i]![j]! - b[i]![j]!)).toBeLessThan(1e-12);
    });
  }

  it("gives new units nonzero incoming and zero outgoing weights, and is deterministic for a seed", () => {
    const l = base([16]);
    const w = widenLearner(l, 32, config, 3);
    const [inN, h, out] = layerSizes(config, w.plan) as [number, number, number];
    const inW = w.genome.subarray(16 * inN * 0, h * inN); // first layer rows, new rows are 16..31
    for (let r = 16; r < h; r++) expect(inW.subarray(r * inN, (r + 1) * inN).some((v) => v !== 0)).toBe(true);
    const second = w.genome.subarray(h * inN + h); // [out][h] then biases
    for (let o = 0; o < out; o++) for (let c = 16; c < h; c++) expect(second[o * h + c]).toBe(0);
    expect(Array.from(widenLearner(l, 32, config, 3).genome)).toEqual(Array.from(w.genome));
    expect(Array.from(widenLearner(l, 32, config, 4).genome)).not.toEqual(Array.from(w.genome));
  });

  it("changes nothing when the layers are already wide enough", () => {
    const l = base([16]);
    expect(Array.from(widenLearner(l, 8, config, 3).genome)).toEqual(Array.from(l.genome));
  });
});

describe("selfPlay --widen", () => {
  const tiny: Partial<SelfPlayOptions> = { rounds: 2, worlds: 2, regimes: ["plains"], crowd: 6, seconds: 6, founders: "oracle,rammer", snapshotEvery: 1, sampleCap: 0, quiet: true, anchor: 0.01 };
  it("starts on the widened learner, resumes, and refuses a different --widen", async () => {
    const from = "founder:grazer";
    const hid = startLearner(from, DEFAULT_OPTIONS.foundersFile).plan.hiddenLayers;
    const state = join(dir, "state.json");
    const first = await runSelfPlay({ ...tiny, from, widen: 24, state, chunk: 1e-9 });
    expect(first.learner.plan.hiddenLayers).toEqual(hid.map(() => 24));
    const second = await runSelfPlay({ ...tiny, from, widen: 24, state });
    expect(second.rounds).toBe(2);
    expect(JSON.parse(readFileSync(state, "utf8")).settings.widen).toBe(24);
    await expect(runSelfPlay({ ...tiny, from, widen: 28, state })).rejects.toThrow(/cannot resume/);
    await expect(runSelfPlay({ ...tiny, from, state })).rejects.toThrow(/cannot resume/);
  }, 240_000);
});
