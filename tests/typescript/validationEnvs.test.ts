import { FOUNDER_IDS } from "../../src/typescript/src/sim/rl/envs.ts";
import { runEpisode, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import { evalEnvs, evalSeedBase, foundersEnvs } from "../../src/typescript/src/sim/rl/heldScore.ts";
import { HELD_BASE } from "../../src/typescript/src/sim/rl/trainer.ts";
import { TRANSFER_BASE } from "../../src/typescript/src/sim/rl/transfer.ts";
import { VALIDATION_SEED_BASE, VALIDATION_TAG, foundersGen, validationEnvs } from "../../src/typescript/src/sim/rl/validationEnvs.ts";
import { scoreEnvs } from "../../src/typescript/src/t11Bench.ts";

describe("validation family", () => {
  it("draws the same env for the same index and different ones across indices", () => {
    expect(foundersGen(3)).toEqual(foundersGen(3));
    expect(JSON.stringify(foundersGen(3))).not.toBe(JSON.stringify(foundersGen(4)));
  });

  it("stays inside the Founders-like ranges for 200 draws", () => {
    const layouts = new Set<string>();
    for (let k = 0; k < 200; k++) {
      const e = foundersGen(k);
      const total = e.rivals.reduce((s, r) => s + r.count, 0);
      expect(total).toBeGreaterThanOrEqual(4);
      expect(total).toBeLessThanOrEqual(18);
      expect(e.rivals.length).toBeGreaterThanOrEqual(1);
      expect(e.rivals.length).toBeLessThanOrEqual(3);
      expect(new Set(e.rivals.map((r) => r.source)).size).toBe(e.rivals.length);
      for (const r of e.rivals) { expect(FOUNDER_IDS).toContain(r.source.slice(8)); expect(r.count).toBeGreaterThanOrEqual(1); }
      expect(e.size[0]).toBeGreaterThanOrEqual(500);
      expect(e.size[1]).toBeLessThanOrEqual(1200);
      expect(e.food).toBeGreaterThanOrEqual(20);
      expect(e.seconds).toBe(180);
      expect(e.tags).toContain(VALIDATION_TAG);
      expect(e.tags).not.toContain("founders");
      layouts.add(e.layout?.kind ?? "none");
    }
    expect([...layouts].sort()).toEqual(["islands", "none", "patch"]);
  });

  it("uses its own seed block and leaves the founders set alone", () => {
    expect(VALIDATION_SEED_BASE).toBeGreaterThan(TRANSFER_BASE + 150_000);
    expect(VALIDATION_SEED_BASE).toBeGreaterThan(HELD_BASE + 50_000);
    expect(evalSeedBase("validation")).toBe(VALIDATION_SEED_BASE);
    expect(evalSeedBase("founders")).toBe(TRANSFER_BASE);
    expect(evalEnvs("founders").map((e) => e.env.id)).toEqual(foundersEnvs().map((e) => e.env.id));
    expect(evalEnvs("validation")).toEqual(validationEnvs());
  });

  it("plays: an episode runs and scoring is deterministic", async () => {
    const [v] = validationEnvs(1);
    const l = randomLearner(v!.env, 7);
    const r = runEpisode(v!.env, l, VALIDATION_SEED_BASE, null, {});
    expect(r.seconds).toBeGreaterThan(0);
    const [a] = await scoreEnvs([l], validationEnvs(1), 1, 1, null, {}, 0, VALIDATION_SEED_BASE);
    const [b] = await scoreEnvs([l], validationEnvs(1), 1, 1, null, {}, 0, VALIDATION_SEED_BASE);
    expect(a).toEqual(b);
  }, 120_000);
});
