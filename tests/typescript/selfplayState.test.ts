import { applyOut, curves, emptyView, envBars, heldChange, opponentMix, OPPONENT_WINDOW, SETTLE_CHECKS, settled, sightHint, worldMix } from "../../src/typescript/src/ui/selfplayState.ts";
import { DEFAULT_SELFPLAY, SELFPLAY_FORM, matchPreset, presetConfig, presetFor, settingsOf } from "../../src/typescript/src/ui/selfplayForm.ts";
import { foundersEnvs, foundersScores } from "../../src/typescript/src/sim/rl/heldScore.ts";
import type { RoundLog } from "../../src/typescript/src/sim/rl/selfplayCore.ts";
import { testRng } from "./helpers.ts";
import type { SelfPlayOut } from "../../src/typescript/src/worker/selfPlayProtocol.ts";
import { SELFPLAY_PRESETS } from "../../src/typescript/src/worker/selfPlayProtocol.ts";

const plan = { rayCount: 3, raySpread: 1, rayLength: 100, hiddenLayers: [4], memoryShort: 0, memoryLong: 0 };
const learner = (n: number) => ({ plan, genome: [n] });
const score = (survival: number) => ({ survival, foodPerMin: survival * 10, poisonPerMin: 1 });
const log = (round: number, over: Partial<RoundLog> = {}): RoundLog => ({
  round, updates: round, worlds: 2, samples: 10, bodies: 4, mainLife: 50, mainLifeShare: 0.5 + round / 100, learnLife: 50, food: 2, foodPerMin: 3, killsPerMin: 0.1, poisonPerMin: 0.4, poison: 1,
  regimes: { plains: 1, famine: 1 }, opponents: { "founder:grazer": 3, h250: 1 }, train: 1, kl: 0, thrust: 0, brake: 0, lr: 0.003, logStd: [0, 0], explainedVar: 0, clipFrac: 0, gradNorm: 0, saturated: [0], thetaNorm: 1, learnSec: 0, forgetting: 0, cycling: 0, snapshot: null, cpu: 0, wall: 2, ...over,
});

describe("applyOut", () => {
  it("builds the view from a run's messages: start, rounds, checks, best, league, done", () => {
    const v = emptyView();
    const feed = (...ms: SelfPlayOut[]): void => void ms.forEach((m) => applyOut(v, m));
    feed({ type: "ready", held: score(0.6), members: 5, poolMissing: false, foundersMissing: false }, { type: "learner", round: 0, which: "best", learner: learner(0) });
    expect(v.start?.survival).toBe(0.6);
    expect(v.best).toMatchObject({ round: 0, learner: learner(0) }); // the start is the first best
    feed({ type: "round", log: log(1) }, { type: "round", log: log(2, { snapshot: "h2" }) });
    expect(v).toMatchObject({ updates: 2, seconds: 4, snapshots: ["h2"], regimes: { plains: 2, famine: 2 } });
    feed({ type: "held", round: 2, score: score(0.7), best: true }, { type: "learner", round: 2, which: "best", learner: learner(2) }, { type: "learner", round: 2, which: "latest", learner: learner(2) });
    expect(v.best).toMatchObject({ round: 2, score: score(0.7) });
    feed({ type: "round", log: log(3) }, { type: "held", round: 4, score: score(0.5), best: false }, { type: "learner", round: 4, which: "latest", learner: learner(4) });
    expect(v.best?.round).toBe(2); // a worse check keeps the best
    expect(v.latest?.round).toBe(4);
    feed({ type: "league", round: 5, rows: [{ id: "main", role: "main", w: 0.5, met: 3 }] }, { type: "note", message: "n" }, { type: "done", round: 3 });
    expect(v).toMatchObject({ status: "done", league: { round: 5 }, notes: ["n"] });
  });

  it("notes a missing pool or founders and ends the run on an error", () => {
    const v = applyOut(emptyView(), { type: "ready", held: score(0.1), members: 1, poolMissing: true, foundersMissing: true });
    expect(v.notes).toHaveLength(2);
    v.status = "running";
    applyOut(v, { type: "error", message: "boom" });
    expect(v).toMatchObject({ status: "idle", error: "boom" });
  });

  it("keeps only the last rounds of opponents", () => {
    const v = emptyView();
    for (let r = 1; r <= OPPONENT_WINDOW + 5; r++) applyOut(v, { type: "round", log: log(r) });
    expect(v.recentOpponents).toHaveLength(OPPONENT_WINDOW);
  });
});

describe("curves and mixes", () => {
  it("pairs each training measure with its held-out check, starts the checks at round 0, and leaves kills without one", () => {
    const v = emptyView();
    applyOut(v, { type: "ready", held: score(0.6), members: 1, poolMissing: false, foundersMissing: false });
    applyOut(v, { type: "round", log: log(1) });
    applyOut(v, { type: "round", log: log(2, { poisonPerMin: NaN }) }); // a round where no main body lived long enough has no rate
    applyOut(v, { type: "held", round: 2, score: score(0.7), best: true });
    const c = curves(v);
    expect(c.share.held).toEqual([{ iter: 0, v: 0.6 }, { iter: 2, v: 0.7 }]);
    expect(c.share.train.map((p) => p.iter)).toEqual([1, 2]);
    expect(c.food.held.map((p) => p.v)).toEqual([6, 7]);
    expect(c.poison.train).toHaveLength(1);
    expect(c.kills.held).toEqual([]);
  });

  it("sums the own snapshots of the opponent mix and orders by share", () => {
    const mix = opponentMix([{ "founder:grazer": 3, h250: 1 }, { h500: 3, "evolved:x:0": 2 }]);
    expect(mix.map((m) => m.name)).toEqual(["own snapshots", "grazer", "x:0"]);
    expect(mix.find((m) => m.name === "own snapshots")!.share).toBeCloseTo(4 / 9);
    expect(mix.reduce((a, m) => a + m.share, 0)).toBeCloseTo(1);
    expect(opponentMix([])).toEqual([]);
    expect(worldMix({ plains: 3, famine: 1 })).toEqual([{ name: "plains", share: 0.75 }, { name: "famine", share: 0.25 }]);
  });

  it("says a held-out change in survival points, flat under half a point", () => {
    expect(heldChange(0.65, 0.6)).toEqual({ text: "+0.050", dir: "up" });
    expect(heldChange(0.55, 0.6)).toEqual({ text: "−0.050", dir: "down" });
    expect(heldChange(0.602, 0.6).dir).toBe("flat");
  });
});

describe("the form", () => {
  it("opens on Recommended, and a preset fills its settings and is found again", () => {
    expect(matchPreset(DEFAULT_SELFPLAY)).toBe("recommended");
    const gentle = presetConfig("gentle");
    expect(gentle).toMatchObject({ lr: 1e-3, epochs: 2 });
    expect(matchPreset(gentle)).toBe("gentle");
    expect(matchPreset({ ...gentle, lr: 2e-3 })).toBeNull();
    expect(presetConfig("gentle", { ...DEFAULT_SELFPLAY, rounds: 500, heldEvery: 5 })).toMatchObject({ rounds: 500, heldEvery: 5 }); // the other fields stay
  });

  it("sends the preset's own gamma and lambda with the form's values and the ticked world types", () => {
    const s = settingsOf({ ...DEFAULT_SELFPLAY, lr: 2e-3 }, ["plains", "famine"], null);
    expect(s).toMatchObject({ regimes: ["plains", "famine"], lr: 2e-3, gamma: 0.995, lambda: 0.95, epochs: 4 });
    expect(settingsOf(presetConfig("gentle"), ["brawl"], "gentle")).toMatchObject({ epochs: 2, lr: 1e-3, killReward: 0 });
    expect(settingsOf({ ...DEFAULT_SELFPLAY, killReward: 0.36 }, ["predation"], null).killReward).toBe(0.36);
    expect(matchPreset({ ...DEFAULT_SELFPLAY, killReward: 0.36 })).toBe("recommended"); // the kill bonus is not part of a preset
    expect(presetConfig("gentle", { ...DEFAULT_SELFPLAY, killReward: 0.36 }).killReward).toBe(0.36);
  });

  it("an edited preset keeps its own long-run settings, not the first preset's", () => {
    const edited = { ...presetConfig("gentle"), lr: 2e-3 };
    expect(matchPreset(edited)).toBeNull();
    const id = presetFor(edited, "gentle");
    expect(id).toBe("gentle");
    const want = settingsOf(presetConfig("gentle"), ["plains"], "gentle");
    expect(settingsOf(edited, ["plains"], id)).toMatchObject({ lr: 2e-3, lrDecay: want.lrDecay, anchor: want.anchor, minibatch: want.minibatch, sampleCap: want.sampleCap });
    expect(want.anchor).not.toBe(settingsOf(DEFAULT_SELFPLAY, ["plains"], "recommended").anchor);
    expect(presetFor(presetConfig("gentle"), "recommended")).toBe("gentle");
  });

  it("sends the long-run settings of the Recommended preset, and notes a start already near the plateau", () => {
    expect(settingsOf(DEFAULT_SELFPLAY, ["plains"], "recommended")).toMatchObject({ sampleCap: 0, minibatch: 1024, lrDecay: 300, lrEnd: 0.1, anchor: 0.002 });
    expect(applyOut(emptyView(), { type: "ready", held: score(0.8), members: 3, poolMissing: false, foundersMissing: false }).notes.join()).toMatch(/near the best self-play reaches/);
    expect(applyOut(emptyView(), { type: "ready", held: score(0.6), members: 3, poolMissing: false, foundersMissing: false }).notes).toEqual([]);
  });

  it("has a field for every config value and ids the Arena's own forms do not use", () => {
    const ids = SELFPLAY_FORM.sections.flatMap((s) => s.fields.map((f) => f.id));
    expect(ids.every((id) => id.startsWith("sp"))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(SELFPLAY_PRESETS.map((p) => p.id)).toEqual(["recommended", "gentle"]);
  });
});

describe("the held-out check's reading", () => {
  const byEnv = (b: number, c: number, l: number, s: number) => ({ "bloom-race": b, "crags-brawl": c, blight: l, "six-realms": s });
  const sc = (survival: number, se = 0.03, env = byEnv(0.7, 0.7, 0.7, 0.7)) => ({ ...score(survival), se, byEnv: env });

  it("lists survival per founders env in the envs' order, empty without the per-env part", () => {
    expect(envBars(sc(0.7, 0.03, byEnv(0.1, 0.2, 0.3, 0.4))).map((b) => [b.id, b.value])).toEqual([["bloom-race", 0.1], ["crags-brawl", 0.2], ["blight", 0.3], ["six-realms", 0.4]]);
    expect(envBars(sc(0.7)).every((b) => b.name.length > 0)).toBe(true);
    expect(envBars(score(0.7))).toEqual([]);
  });

  // Checks every 10 rounds of a run whose survival is f(check), each with standard error se; the round at which the note first shows.
  const settledAt = (f: (check: number) => number, se: number, checks = 60): number | null => {
    const at = (k: number) => ({ round: 10 * k, score: sc(f(k), se) });
    for (let n = 1; n <= checks; n++) if (settled({ start: at(0).score, helds: Array.from({ length: n }, (_, k) => at(k + 1)) })) return 10 * n;
    return null;
  };

  it("never calls a slow steady gain settled", () => {
    for (const se of [0.01, 0.03, 0.063]) expect(settledAt((k) => 0.3 + 0.01 * k, se), `se ${se}`).toBeNull(); // 0.10 per 100 rounds
    expect(settledAt((k) => 0.3 + 0.01 * k + 0.02 * (-1) ** k, 0.03)).toBeNull(); // the same gain under scatter
  });

  it("calls a flat run settled, later when each check is noisier, and never on a short history", () => {
    expect(settledAt(() => 0.7, 0.01)).toBe(10 * (SETTLE_CHECKS - 1));
    const [calm, noisy] = [settledAt(() => 0.7, 0.03)!, settledAt(() => 0.7, 0.063)!];
    expect(calm).toBeLessThanOrEqual(150);
    expect(noisy).toBeGreaterThan(calm);
    expect(noisy).toBeLessThanOrEqual(300);
    expect(settledAt((k) => 0.8 - 0.01 * k, 0.03)).not.toBeNull(); // a decline too: more rounds do not help
    expect(settled({ start: null, helds: [] })).toBe(false);
  });

  it("calls noisy flat runs settled, and seldom a noisy gain", () => {
    const rng = testRng(3), se = 0.05, runs = 100;
    const shown = (f: (k: number) => number): number => Array.from({ length: runs }, () => {
      const y = Array.from({ length: 61 }, (_, k) => f(k) + se * rng.normal());
      return settledAt((k) => y[k]!, se);
    }).filter((r) => r !== null && r <= 400).length;
    expect(shown(() => 0.6)).toBeGreaterThan(90);
    expect(shown((k) => 0.3 + 0.01 * k)).toBeLessThan(10);
  });

  it("waits for a run that learned first and then went flat", () => {
    const f = (k: number): number => 0.7 - 0.3 * Math.exp(-k / 5);
    const at = settledAt(f, 0.03)!;
    expect(at).toBeGreaterThan(150); // 95% of the gain is made by round 150
    expect(at).toBeLessThanOrEqual(300);
  });

  it("hints at longer sight only when the patch envs lag the others", () => {
    expect(sightHint(sc(0.6, 0.03, byEnv(0.4, 0.8, 0.8, 0.5)))).toMatch(/longer sight/);
    expect(sightHint(sc(0.6, 0.03, byEnv(0.8, 0.5, 0.5, 0.8)))).toBeNull(); // the others are the weak ones
    expect(sightHint(sc(0.6, 0.03, byEnv(0.7, 0.72, 0.7, 0.68)))).toBeNull(); // no gap
    expect(sightHint(score(0.6))).toBeNull();
  });

  it("foundersScores adds the standard error over seeds and survival per env", () => {
    const envs = foundersEnvs();
    const per = (v: number[]) => ({ survival: v, foodPerMin: v, poisonPerMin: v }) as never;
    const g = { name: "0", source: "", envs: Object.fromEntries(envs.map((e, i) => [e.env.id, per(i === 0 ? [0.2, 0.4, 0.6, 0.8] : [0.5, 0.5, 0.5, 0.5])])) };
    const r = foundersScores(g, envs);
    expect(r.byEnv![envs[0]!.env.id]).toBeCloseTo(0.5);
    expect(r.se).toBeCloseTo(Math.sqrt(0.0125 / 3) / 2, 6); // per-seed means 0.425 .. 0.575, sd 0.0645, over 4 seeds
    expect(foundersScores({ ...g, envs: Object.fromEntries(envs.map((e) => [e.env.id, per([0.5])])) }, envs).se).toBeUndefined(); // one seed has no spread
  });
});
