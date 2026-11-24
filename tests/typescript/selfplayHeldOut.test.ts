import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { heldOutScore } from "../../src/typescript/src/selfPlay.ts";
import { loadLibraryFile } from "../../src/typescript/src/cliArgs.ts";
import { heldScore } from "../../src/typescript/src/sim/rl/heldScore.ts";

// The held-out check must play the Founders envs against the real founder rivals, as t11Bench and the Arena tab do (an empty library silently gives random-brain rivals).
describe("selfPlay held-out check", () => {
  it("scores the Founders envs with the founder rivals", async () => {
    const d = JSON.parse(readFileSync(new URL("../../src/typescript/public/live-founders.json", import.meta.url), "utf8"));
    const f = d.founders.find((x: { name: string }) => x.name === "Grazer");
    const learner = { plan: f.plan, genome: f.genome };
    const got = await heldOutScore(learner, 4, 1);
    expect(got).toEqual(heldScore(learner, 4, null, loadLibraryFile(undefined)));
    expect(got).not.toEqual(heldScore(learner, 4, null, {}));
  }, 120_000);
});
