import { readFileSync } from "node:fs";
import { heldOutScore } from "../../src/typescript/src/selfPlay.ts";
import { loadLibraryFile } from "../../src/typescript/src/cliArgs.ts";
import { CORE_DEFAULTS, SelfPlayCore } from "../../src/typescript/src/sim/rl/selfplayCore.ts";
import type { Learner } from "../../src/typescript/src/sim/rl/env.ts";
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

  it("a check that beats the best is kept only when the confirm hook passes it on other seeds", async () => {
    const d = JSON.parse(readFileSync(new URL("../../src/typescript/public/live-founders.json", import.meta.url), "utf8"));
    const f = d.founders[0];
    const start: Learner = { plan: f.plan, genome: Float32Array.from(f.genome) };
    const scores = [0.5, 0.6, 0.7];
    const confirms: number[] = [];
    let ok = false;
    const hooks = { score: async () => ({ survival: scores.shift()!, foodPerMin: 1, poisonPerMin: 0 }), confirm: async (_l: Learner, _n: number, bar: number) => (confirms.push(bar), ok) };
    const core = new SelfPlayCore({ ...CORE_DEFAULTS, evalEvery: 1, evalSeeds: 1, regimes: ["plains"] }, start, [], {} as never, hooks);
    expect((await core.check()).best).toBe(true); // the first check is the best, nothing to confirm against
    expect((await core.check()).best).toBe(false); // 0.6 beats 0.5 but fails the confirmation
    expect(core.best).toBe(0.5);
    ok = true;
    expect((await core.check()).best).toBe(true);
    expect(core.best).toBe(0.7);
    expect(confirms).toEqual([0.5, 0.5]);
  });
});
