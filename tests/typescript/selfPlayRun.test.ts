import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseFounders } from "../../src/typescript/src/live/founders.ts";
import { withFounders } from "../../src/typescript/src/sim/rl/library.ts";
import { serialiseLearner } from "../../src/typescript/src/sim/rl/library.ts";
import { TRANSFER_BASE } from "../../src/typescript/src/sim/rl/transfer.ts";
import { EVAL_SEED_OFFSET, foundersEnvs, foundersScores, heldScore } from "../../src/typescript/src/sim/rl/heldScore.ts";
import { scoreEnvs } from "../../src/typescript/src/rlScore.ts";
import { REGIMES } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";
import { createLeaguePool } from "../../src/typescript/src/worker/nodePool.ts";
import { SELFPLAY_PRESETS } from "../../src/typescript/src/worker/selfPlayProtocol.ts";
import type { SelfPlayOut } from "../../src/typescript/src/worker/selfPlayProtocol.ts";
import { CONFIRM_SEED_OFFSET, SelfPlayRun, coreOptions } from "../../src/typescript/src/worker/selfPlayRun.ts";
import type { Start } from "../../src/typescript/src/worker/selfPlayRun.ts";
import type { TrainingAssets } from "../../src/typescript/src/worker/trainingHost.ts";

const founders = parseFounders(JSON.parse(readFileSync(fileURLToPath(new URL("../../src/typescript/public/live-founders.json", import.meta.url)), "utf8")));
const assets: TrainingAssets = { pool: null, library: withFounders({}, founders), founders };
const grazer = founders.find((f) => f.id === "grazer")!;

// Tiny worlds (6 bodies, 6 s, plains) and a one-seed held-out check, so a round takes a moment.
const startOf = (over: Partial<Start> = {}): Start => ({
  type: "start",
  learner: serialiseLearner({ plan: grazer.plan, genome: Float32Array.from(grazer.genome) }),
  settings: { regimes: ["plains"], worlds: 2, crowd: 6, seconds: 6, epochs: 1 },
  leagueFounders: true,
  seed: 1,
  rounds: 3,
  heldEvery: 2,
  heldSeeds: 1,
  poolUrl: "",
  libraryUrl: "",
  foundersUrl: "",
  ...over,
});
const make = (start: Start, out: SelfPlayOut[]): SelfPlayRun => new SelfPlayRun(start, assets, createLeaguePool(1), (m) => out.push(m));
const types = (out: SelfPlayOut[]): string[] => out.map((m) => m.type);
// The ready message of a run that is stopped as soon as it is ready.
async function ready(over: Partial<Start>): Promise<Extract<SelfPlayOut, { type: "ready" }>> {
  const out: SelfPlayOut[] = [];
  const run: SelfPlayRun = new SelfPlayRun(startOf({ rounds: 1, heldEvery: 100, ...over }), assets, createLeaguePool(1), (m) => {
    out.push(m);
    if (m.type === "ready") run.stop();
  });
  await run.run();
  return out[0] as Extract<SelfPlayOut, { type: "ready" }>;
}
const tick = (ms = 0): Promise<void> => new Promise((done) => setTimeout(done, ms));

describe("SelfPlayRun", () => {
  it("runs the rounds: ready, the start as best, rounds, held-out checks, league rows, the latest learner, done", async () => {
    const out: SelfPlayOut[] = [];
    await make(startOf(), out).run();
    expect(types(out).slice(0, 2)).toEqual(["ready", "learner"]);
    expect(out.filter((m) => m.type === "round").map((m) => m.type === "round" && m.log.round)).toEqual([1, 2, 3]);
    expect(out.filter((m) => m.type === "held").map((m) => m.type === "held" && m.round)).toEqual([2]); // every 2nd round
    expect(types(out).slice(-2)).toEqual(["learner", "done"]);
    const last = out[out.length - 2]!;
    expect(last.type === "learner" && last.which === "latest" && last.round === 3).toBe(true);
    const ready = out[0]!;
    expect(ready.type === "ready" && ready.members).toBeGreaterThan(1); // main and the founders
    const log = out.find((m) => m.type === "round");
    expect(log?.type === "round" && Number.isFinite(log.log.mainLifeShare) && Number.isFinite(log.log.foodPerMin) && log.log.samples > 0).toBe(true);
  }, 240_000);

  it("keeps a best learner only when the held-out survival improves on the best so far", async () => { // the second seed block can still reject an improvement
    const out: SelfPlayOut[] = [];
    await make(startOf({ rounds: 4, heldEvery: 1 }), out).run();
    let best = (out[0] as Extract<SelfPlayOut, { type: "ready" }>).held.survival;
    let seen = 0;
    out.forEach((m, i) => {
      if (m.type !== "held") return;
      if (m.best) expect(m.score.survival).toBeGreaterThan(best);
      const next = out[i + 1]!;
      expect(next.type === "learner" && next.which === "best").toBe(m.best);
      if (m.best) best = m.score.survival;
      seen++;
    });
    expect(seen).toBe(4);
  }, 300_000);

  it("confirms a new best on seeds the first check does not use", async () => {
    const seeds = 32; // the most the run takes
    const block = (from: number): number[] => Array.from({ length: seeds }, (_, k) => from + k);
    expect(block(CONFIRM_SEED_OFFSET).filter((s) => block(EVAL_SEED_OFFSET).includes(s))).toEqual([]);
  });

  it("stops after the round in progress with the latest learner, also from a pause", async () => {
    const out: SelfPlayOut[] = [];
    const run = make(startOf({ rounds: 0, heldEvery: 100 }), out);
    const done = run.run();
    while (!out.some((m) => m.type === "round")) await tick(5);
    run.stop();
    await done;
    expect(types(out).slice(-2)).toEqual(["learner", "done"]);
    expect(out.filter((m) => m.type === "round").length).toBeLessThanOrEqual(2);

    const out2: SelfPlayOut[] = [];
    const paused = make(startOf({ rounds: 0, heldEvery: 100 }), out2);
    paused.pause();
    const done2 = paused.run();
    await tick(50);
    paused.stop();
    await done2;
    expect(types(out2).slice(-1)).toEqual(["done"]);
    expect(out2.some((m) => m.type === "round")).toBe(false);
  }, 240_000);

  it("ends without the start's check when stopped before the first round", async () => {
    const out: SelfPlayOut[] = [];
    const run = make(startOf(), out);
    run.stop();
    await run.run();
    expect(types(out)).toEqual(["learner", "done"]);
  }, 60_000);

  it("holds still while paused and goes on after resume", async () => {
    const out: SelfPlayOut[] = [];
    const run = make(startOf({ rounds: 3, heldEvery: 100 }), out);
    const done = run.run();
    while (!out.some((m) => m.type === "round")) await tick(5);
    run.pause();
    await tick(300); // lets a round already in flight end
    const rounds = (): number => out.filter((m) => m.type === "round").length;
    const held = rounds();
    await tick(300);
    expect(rounds()).toBe(held);
    expect(types(out)).not.toContain("done");
    run.resume();
    await done;
    expect(rounds()).toBe(3);
  }, 240_000);

  it("leagueFounders off leaves the founders out of the league; a bad start genome is an error", async () => {
    const out: SelfPlayOut[] = [];
    const withFounders = (await ready({})).members;
    await make(startOf({ rounds: 1, heldEvery: 100, leagueFounders: false }), out).run();
    expect((out[0] as Extract<SelfPlayOut, { type: "ready" }>).members).toBe(withFounders - founders.length);
    const bad = startOf();
    bad.learner = { ...bad.learner, genome: bad.learner.genome.slice(1) };
    await expect(make(bad, []).run()).rejects.toThrow(/does not fit/);
  }, 240_000);
});

describe("coreOptions", () => {
  it("keeps every setting within its range and falls back for bad values", () => {
    const o = coreOptions({ regimes: ["nope" as never], worlds: 1e9, lr: -1, epochs: NaN, gamma: 2, foodReward: -3, crowd: 1e6, seconds: -4, killReward: 99 }, -5);
    expect(o.regimes).toEqual(REGIMES);
    expect(o).toMatchObject({ worlds: 16, lr: 1e-5, epochs: 4, gamma: 0.9999, foodReward: 0, killReward: 5, crowd: 60, seconds: 0, seed: 0 });
    expect(coreOptions({ regimes: ["famine", "plains"] }, 7).regimes).toEqual(["plains", "famine"]); // in REGIMES order
    expect(coreOptions({ regimes: ["predation", "plains"], killReward: 0.36 }, 7)).toMatchObject({ regimes: ["plains", "predation"], killReward: 0.36 }); // the extra world types are allowed
  });

  it("the presets are the recommended and the gentle setting, and sit within the ranges", () => {
    const [rec, gentle] = SELFPLAY_PRESETS;
    expect(rec!.settings).toMatchObject({ lr: 3e-3, epochs: 4, gamma: 0.995, lambda: 0.95, foodReward: 0.3, poisonCost: 0.3, sampleCap: 0, minibatch: 1024, lrDecay: 300, lrEnd: 0.1, anchor: 0.002 });
    expect(coreOptions({ ...rec!.settings, regimes: [...REGIMES] }, 1)).toMatchObject({ sampleCap: 0, minibatch: 1024, lrDecay: 300, lrEnd: 0.1, anchor: 0.002 });
    expect(coreOptions({ regimes: [...REGIMES], sampleCap: -5, minibatch: 1, lrDecay: 1e9, lrEnd: 0, anchor: 9 }, 1)).toMatchObject({ sampleCap: 0, minibatch: 64, lrDecay: 100000, lrEnd: 0.01, anchor: 0.1 });
    expect(coreOptions({ regimes: [...REGIMES] }, 1)).toMatchObject({ sampleCap: 16384, minibatch: 256, lrDecay: 0, lrEnd: 1, anchor: 0 }); // a settings object without them keeps the core defaults
    expect(gentle!.settings).toMatchObject({ lr: 1e-3, epochs: 2 });
    for (const p of SELFPLAY_PRESETS) expect(coreOptions({ ...p.settings, regimes: [...REGIMES] }, 1)).toMatchObject(p.settings);
  });
});

describe("heldScore", () => {
  it("is the measure selfPlay --eval-every and t11Bench score, on this thread", async () => {
    const l = { plan: grazer.plan, genome: Float32Array.from(grazer.genome) };
    const envs = foundersEnvs();
    const [g] = await scoreEnvs([l], envs, 1, 1, null, {}, TRANSFER_BASE + EVAL_SEED_OFFSET);
    expect(heldScore(l, 1, null, {})).toEqual(foundersScores(g!, envs));
  }, 120_000);
});
