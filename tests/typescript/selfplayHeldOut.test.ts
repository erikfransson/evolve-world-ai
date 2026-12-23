import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSelfPlay } from "../../src/typescript/src/selfPlay.ts";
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
    const dir = mkdtempSync(join(tmpdir(), "selfplayheld-"));
    try {
      const log = join(dir, "log.jsonl");
      await runSelfPlay({ from: "founder:grazer", rounds: 0, evalEvery: 1, evalSeeds: 4, log, quiet: true }); // the check of the start
      const got = JSON.parse(readFileSync(log, "utf8")).heldOut;
      expect(got).toEqual(heldScore(learner, 4, null, loadLibraryFile(undefined)));
      expect(got).not.toEqual(heldScore(learner, 4, null, {}));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  // A core whose checks return the given pairs in order: survival on the first and on the second seed block (null: a host without the second).
  function coreOf(pairs: [number, number | null][]): { core: SelfPlayCore; asked: number[] } {
    const d = JSON.parse(readFileSync(new URL("../../src/typescript/public/live-founders.json", import.meta.url), "utf8"));
    const start: Learner = { plan: d.founders[0].plan, genome: Float32Array.from(d.founders[0].genome) };
    const asked: number[] = []; // the checks that went on to the second block
    let k = -1;
    const score = async () => ({ survival: pairs[++k]![0], foodPerMin: 1, poisonPerMin: 0 });
    const hooks = pairs.some((p) => p[1] === null) ? { score } : { score, confirm: async () => (asked.push(k), pairs[k]![1]!) };
    return { core: new SelfPlayCore({ ...CORE_DEFAULTS, evalEvery: 1, evalSeeds: 1, regimes: ["plains"] }, start, [], {} as never, hooks), asked };
  }
  const checks = async (core: SelfPlayCore, n: number): Promise<boolean[]> => {
    const out: boolean[] = [];
    for (let i = 0; i < n; i++) out.push((await core.check()).best);
    return out;
  };

  it("a new best must beat the old best on both seed blocks, each against its own score there", async () => {
    // The second block is easier: 0.65 there is above the old best's 0.5 on the first block, but below its 0.7 on the second.
    const { core, asked } = coreOf([[0.5, 0.7], [0.6, 0.65], [0.4, 0.9], [0.55, 0.75], [0.56, 0.74]]);
    expect(await checks(core, 5)).toEqual([true, false, false, true, false]);
    expect(core.best).toBe(0.55);
    expect(asked).toEqual([0, 1, 3, 4]); // a check below the best on the first block stops there
    expect(core.save()).toMatchObject({ best: 0.55, bestConfirm: 0.75 });
  });

  it("without a second block the first decides, and nothing of it is saved", async () => {
    const { core } = coreOf([[0.5, null], [0.6, null], [0.55, null]]);
    expect(await checks(core, 3)).toEqual([true, true, false]);
    expect(core.save()).not.toHaveProperty("bestConfirm");
  });

  it("a state saved without the second score resumes: the next learner above its best is taken and sets it", async () => {
    const { core: old } = coreOf([[0.5, 0.7]]);
    await checks(old, 1);
    const saved = JSON.parse(JSON.stringify(old.save()));
    const resume = (state: typeof saved, pairs: [number, number][]) => {
      const { core } = coreOf(pairs);
      core.load(state, () => old.start.genome.length);
      return core;
    };
    const same = resume(saved, [[0.6, 0.65]]);
    expect(await checks(same, 1)).toEqual([false]); // the saved second score still holds
    const { bestConfirm: _, ...older } = saved;
    const core = resume(older, [[0.45, 0.9], [0.6, 0.65], [0.7, 0.6]]);
    expect(await checks(core, 3)).toEqual([false, true, false]);
    expect(core.save()).toMatchObject({ best: 0.6, bestConfirm: 0.65 });
  });
});
