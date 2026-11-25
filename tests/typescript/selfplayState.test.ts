import { applyOut, curves, emptyView, heldChange, opponentMix, OPPONENT_WINDOW, worldMix } from "../../src/typescript/src/ui/selfplayState.ts";
import { DEFAULT_SELFPLAY, SELFPLAY_FORM, matchPreset, presetConfig, presetFor, settingsOf } from "../../src/typescript/src/ui/selfplayForm.ts";
import type { RoundLog } from "../../src/typescript/src/sim/rl/selfplayCore.ts";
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
