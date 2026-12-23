import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLANK_ENV, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import { averageLearners } from "../../src/typescript/src/sim/rl/average.ts";
import { serialiseLearner } from "../../src/typescript/src/sim/rl/library.ts";

const CLI = new URL("../../src/typescript/src/avgLearners.ts", import.meta.url).pathname;

describe("averageLearners", () => {
  const a = randomLearner(BLANK_ENV, 1), b = { plan: a.plan, genome: randomLearner(BLANK_ENV, 1).genome.map((v, i) => v + 0.1 * (i % 5)) };

  it("takes the weight mean and keeps the plan", () => {
    const m = averageLearners([a, b]) as { plan: unknown; genome: Float32Array };
    expect(m.plan).toEqual(a.plan);
    for (const i of [0, 7, a.genome.length - 1]) expect(m.genome[i]).toBeCloseTo((a.genome[i]! + b.genome[i]!) / 2, 6);
    expect((averageLearners([a]) as { genome: Float32Array }).genome).toEqual(a.genome);
  });

  it("rejects different plans and nothing", () => {
    const other = { plan: { ...a.plan, rayLength: a.plan.rayLength + 10 }, genome: a.genome };
    expect(typeof averageLearners([a, other])).toBe("string");
    expect(typeof averageLearners([])).toBe("string");
  });

  it("the command line writes the mean of two files and fails on different plans", () => {
    const d = mkdtempSync(join(tmpdir(), "avg-"));
    const put = (n: string, l: typeof a): string => { writeFileSync(join(d, n), JSON.stringify(serialiseLearner(l))); return join(d, n); };
    const fa = put("a.json", a), fb = put("b.json", b), out = join(d, "o.json");
    execFileSync("node", [CLI, fa, fb, "--out", out]);
    const o = JSON.parse(readFileSync(out, "utf8")) as { genome: number[] };
    const ra = serialiseLearner(a).genome, rb = serialiseLearner(b).genome;
    expect(o.genome[3]).toBeCloseTo((ra[3]! + rb[3]!) / 2, 3);
    const fc = put("c.json", { plan: { ...a.plan, rayLength: a.plan.rayLength + 10 }, genome: a.genome });
    expect(() => execFileSync("node", [CLI, fa, fc, "--out", join(d, "x.json")], { stdio: "pipe" })).toThrow();
  });
});
