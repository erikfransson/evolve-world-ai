import { BLANK_ENV, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import { TRANSFER_BASE } from "../../src/typescript/src/sim/rl/transfer.ts";
import type { BatteryEnv } from "../../src/typescript/src/sim/rl/transfer.ts";
import { foundersEnvs, parseBenchArgs, pairedTransfer, scoreEnvs, transferScores } from "../../src/typescript/src/t11Bench.ts";

const TINY: BatteryEnv[] = [{ env: { ...BLANK_ENV, id: "t-tiny", size: [200, 200], food: 3, poison: 2, seconds: 3 }, group: "small" }];

describe("t11Bench", () => {
  it("parses arguments with the documented defaults", () => {
    const a = parseBenchArgs(["a.json", "dir", "--baseline", "b.json", "--live", "--worlds", "1"]);
    expect(a).toMatchObject({ learners: ["a.json", "dir"], baseline: "b.json", seeds: 64, threads: 2, live: true, worlds: 1, copies: 6, founderCopies: 800, liveSeconds: 240 });
    expect(parseBenchArgs(["x.json"]).live).toBe(false);
  });

  it("scores a learner deterministically and pairs it with itself at zero", async () => {
    const l = randomLearner(TINY[0]!.env, 5);
    const [a] = await scoreEnvs([l], TINY, 3, 1);
    const [b] = await scoreEnvs([l], TINY, 3, 1);
    expect(a).toEqual(b);
    const t = transferScores(a!, TINY);
    expect(t.all!.survival).toBeGreaterThan(0);
    expect(t.all!.survival).toBeLessThanOrEqual(1);
    expect(pairedTransfer(a!, b!, TINY).all!.survival.mean).toBe(0);
    expect(TRANSFER_BASE).toBeGreaterThan(0);
    expect(Array.isArray(foundersEnvs())).toBe(true);
  });

  it("refuses a second multi-thread call while the kept workers are busy, and works again after", { timeout: 60_000 }, async () => {
    const l = randomLearner(TINY[0]!.env, 5);
    const first = scoreEnvs([l], TINY, 4, 2);
    await expect(scoreEnvs([l], TINY, 4, 2)).rejects.toThrow(/at once/);
    const [a] = await first;
    const [b] = await scoreEnvs([l], TINY, 4, 2);
    expect(b).toEqual(a);
    expect(a).toEqual((await scoreEnvs([l], TINY, 4, 1))[0]);
  });
});
