import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLeaguePool } from "../../src/typescript/src/worker/nodePool.ts";
import type { CrowdJob } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import { runSelfPlay, splitBodies } from "../../src/typescript/src/selfPlay.ts";
import type { RoundLog, SelfPlayOptions } from "../../src/typescript/src/selfPlay.ts";

// Tiny worlds: 6 bodies for 6 s on the plains regime, two founders as the league's opponents.
const tiny: Partial<SelfPlayOptions> = { rounds: 2, worlds: 2, regimes: ["plains"], crowd: 6, seconds: 6, founders: "oracle,rammer", snapshotEvery: 1, sampleCap: 0, quiet: true };
const core = (l: RoundLog): Omit<RoundLog, "cpu" | "wall" | "learnSec" | "playSec" | "evalSec"> => { const { cpu: _c, wall: _w, learnSec: _l, playSec: _p, evalSec: _e, ...rest } = l; return rest; };
const dir = mkdtempSync(join(tmpdir(), "selfplay-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("selfPlay", () => {
  it("is deterministic for a seed over two rounds, and the seed matters", async () => {
    const a = await runSelfPlay(tiny);
    const b = await runSelfPlay(tiny);
    expect(a.logs.map(core)).toEqual(b.logs.map(core));
    expect(Array.from(a.learner.genome)).toEqual(Array.from(b.learner.genome));
    expect(a.logs[0]!.samples).toBeGreaterThan(0);
    expect(a.league.mainUpdates).toBe(2);
    const c = await runSelfPlay({ ...tiny, seed: 2 });
    expect(Array.from(c.learner.genome)).not.toEqual(Array.from(a.learner.genome));
  }, 120_000);

  it("resumes after a chunk to the same result as an uninterrupted run", async () => {
    const whole = await runSelfPlay(tiny);
    const state = join(dir, "state.json");
    const first = await runSelfPlay({ ...tiny, state, chunk: 1e-9 });
    expect(first.rounds).toBe(1);
    expect(first.stopped).toBe("chunk");
    const second = await runSelfPlay({ ...tiny, state });
    expect(second.rounds).toBe(2);
    expect(core(second.logs[0]!)).toEqual(core(whole.logs[1]!));
    expect(Array.from(second.learner.genome)).toEqual(Array.from(whole.learner.genome));
    expect(second.league.members.map((m) => m.id)).toEqual(whole.league.members.map((m) => m.id));
    await expect(runSelfPlay({ ...tiny, state, worlds: 3 })).rejects.toThrow(/cannot resume/);
    const saved = JSON.parse(readFileSync(state, "utf8"));
    delete saved.settings.rules; // saved before full thrust cost 3 on Live
    writeFileSync(state, JSON.stringify(saved));
    await expect(runSelfPlay({ ...tiny, state })).rejects.toThrow(/rules: saved undefined/);
  }, 180_000);

  it("--single learns from exactly one body per world", async () => {
    const one = await runSelfPlay({ ...tiny, rounds: 1, single: true });
    expect(one.logs[0]!.bodies).toBe(tiny.worlds);
    const all = await runSelfPlay({ ...tiny, rounds: 1 });
    expect(all.logs[0]!.bodies).toBeGreaterThan(tiny.worlds!);
  }, 120_000);

  it("--single plays its other main bodies stochastically, to the same end as the shared run", async () => {
    const jobs: CrowdJob[] = [];
    const ends: { ticks: number; full: boolean; alive: number; policyBodies: number }[] = [];
    const inner = createLeaguePool(1);
    const play = inner.play.bind(inner);
    inner.play = async (js) => {
      const rs = await play(js);
      js.forEach((j, i) => {
        jobs.push(j);
        const r = rs[i]!;
        ends.push({ ticks: r.ticks, full: r.full, alive: r.outcomes.filter((o) => o.alive && j.world.groups[o.group]!.policy !== null).length, policyBodies: r.rollouts[0]!.length });
      });
      return rs;
    };
    const one = await runSelfPlay({ ...tiny, rounds: 1, single: true }, inner);
    jobs.forEach((j, i) => {
      const mains = j.world.groups.filter((g) => g.name === "main");
      expect(mains.length).toBeGreaterThan(0);
      expect(mains.every((g) => g.policy === 0)).toBe(true); // stochastic, held actions, samples collected (and dropped)
      const total = mains.reduce((a, g) => a + g.count, 0);
      expect(ends[i]!.policyBodies).toBe(total);
      expect(ends[i]!.full || ends[i]!.alive === 0).toBe(true); // ends when all of the policy's bodies are dead, or at the cap
    });
    expect(one.logs[0]!.bodies).toBe(tiny.worlds);
    inner.close();
  }, 120_000);

  it("draws other world layouts for another seed", async () => {
    const first = async (seed: number): Promise<number[]> => {
      const seen: number[] = [];
      const inner = createLeaguePool(1);
      const play = inner.play.bind(inner);
      inner.play = (js) => { seen.push(...js.map((j) => j.world.cast[0]!.x)); return play(js); };
      await runSelfPlay({ ...tiny, seed, rounds: 1 }, inner);
      inner.close();
      return seen;
    };
    expect(await first(1)).not.toEqual(await first(2));
  }, 120_000);

  it("gives the same result on 2 worker threads as inline", async () => {
    const a = await runSelfPlay({ ...tiny, rounds: 1 });
    const b = await runSelfPlay({ ...tiny, rounds: 1, threads: 2 });
    expect(b.logs.map(core)).toEqual(a.logs.map(core));
    expect(Array.from(b.learner.genome)).toEqual(Array.from(a.learner.genome));
  }, 120_000);

  it("logs food/min, thrust, brake share and the update's diagnostics every round", async () => {
    const r = await runSelfPlay({ ...tiny, rounds: 1 });
    const l = r.logs[0]!;
    for (const v of [l.foodPerMin, l.thrust, l.brake, l.lr, l.explainedVar, l.clipFrac, l.gradNorm, l.thetaNorm, ...l.logStd, ...l.saturated]) expect(Number.isFinite(v)).toBe(true);
    expect(l.brake).toBeGreaterThanOrEqual(0);
    expect(l.brake).toBeLessThanOrEqual(1);
    expect(Math.abs(l.thrust)).toBeLessThanOrEqual(1);
    expect(l.logStd).toHaveLength(2);
    expect(l.lr).toBe(3e-3);
  }, 120_000);

  it("--lr-decay lowers the lr linearly to --lr-end and changes the training", async () => {
    const flat = await runSelfPlay({ ...tiny, rounds: 3 });
    const decay = await runSelfPlay({ ...tiny, rounds: 3, lrDecay: 2, lrEnd: 0.1 });
    expect(decay.logs.map((l) => l.lr)).toEqual([3e-3, 3e-3 * 0.55, 3e-3 * 0.1].map((x) => expect.closeTo(x, 12)));
    expect(core(decay.logs[0]!)).toEqual(core(flat.logs[0]!)); // the first update has the full lr
    expect(Array.from(decay.learner.genome)).not.toEqual(Array.from(flat.learner.genome));
  }, 180_000);

  it("--anchor keeps the weights nearer the start", async () => {
    const dist = (g: Float32Array, s: Float32Array): number => Math.hypot(...Array.from(g, (x, i) => x - s[i]!));
    const free = await runSelfPlay({ ...tiny, rounds: 2, lr: 0.03 });
    const held = await runSelfPlay({ ...tiny, rounds: 2, lr: 0.03, anchor: 10 });
    const start = (await runSelfPlay({ ...tiny, rounds: 0 })).learner.genome;
    expect(dist(held.learner.genome, start)).toBeLessThan(0.8 * dist(free.learner.genome, start));
  }, 180_000);

  it("--eval-every scores the start and every N updates on held-out seeds, keeps the best, and resumes to the same result", async () => {
    const opts = { ...tiny, rounds: 2, evalEvery: 1, evalSeeds: 1 };
    const log = join(dir, "eval.jsonl");
    const best = join(dir, "best.json");
    const whole = await runSelfPlay({ ...opts, log, best });
    const lines = readFileSync(log, "utf8").trim().split("\n").map((x) => JSON.parse(x) as { round: number; heldOut?: { survival: number }; best?: boolean });
    expect(lines.map((x) => x.round)).toEqual([0, 1, 2]);
    for (const x of lines) expect(x.heldOut!.survival).toBeGreaterThanOrEqual(0);
    expect(lines[0]!.best).toBe(true);
    const top = Math.max(...lines.map((x) => x.heldOut!.survival));
    const last = lines.filter((x) => x.best).pop()!;
    expect(last.heldOut!.survival).toBe(top);
    expect(existsSync(best)).toBe(true);
    const state = join(dir, "eval-state.json");
    await runSelfPlay({ ...opts, state, chunk: 1e-9 });
    const second = await runSelfPlay({ ...opts, state });
    expect(core(second.logs[0]!)).toEqual(core(whole.logs[1]!));
    expect(JSON.parse(readFileSync(state, "utf8")).best).toBe(top);
  }, 240_000);

  it("resets the saved best held-out score when the state predates the current check", async () => {
    const opts = { ...tiny, evalEvery: 1, evalSeeds: 1 };
    const kept = join(dir, "cv-kept.json"), old = join(dir, "cv-old.json");
    for (const f of [kept, old]) await runSelfPlay({ ...opts, rounds: 1, state: f });
    const edit = (f: string, drop: boolean): void => {
      const st = JSON.parse(readFileSync(f, "utf8"));
      st.best = 99;
      if (drop) delete st.checkVersion;
      writeFileSync(f, JSON.stringify(st));
    };
    edit(kept, false); edit(old, true);
    await runSelfPlay({ ...opts, rounds: 2, state: kept });
    await runSelfPlay({ ...opts, rounds: 2, state: old });
    expect(JSON.parse(readFileSync(kept, "utf8")).best).toBe(99);
    expect(JSON.parse(readFileSync(old, "utf8")).best).toBeLessThan(99);
  }, 240_000);

  it("--log-std-min reaches Ppo: a floor above the start raises the log-std, and a state saved with it resumes", async () => {
    const free = await runSelfPlay({ ...tiny, rounds: 1 });
    const floored = await runSelfPlay({ ...tiny, rounds: 1, logStdMin: -0.2 });
    const avg = (a: number[]): number => a.reduce((x, y) => x + y, 0) / a.length;
    expect(avg(free.logs[0]!.logStd)).toBeLessThan(-0.4);
    expect(avg(floored.logs[0]!.logStd)).toBeGreaterThan(-0.25);
    const state = join(dir, "lsm-state.json");
    const whole = await runSelfPlay({ ...tiny, logStdMin: -0.2 });
    await runSelfPlay({ ...tiny, logStdMin: -0.2, state, chunk: 1e-9 });
    const second = await runSelfPlay({ ...tiny, logStdMin: -0.2, state });
    expect(core(second.logs[0]!)).toEqual(core(whole.logs[1]!));
  }, 240_000);

  it("leaves the new options out of the resume settings at their defaults", async () => {
    const state = join(dir, "plain-state.json");
    await runSelfPlay({ ...tiny, rounds: 1, state });
    const settings = JSON.parse(readFileSync(state, "utf8")).settings as Record<string, unknown>;
    for (const k of ["lrDecay", "lrEnd", "anchor", "evalEvery", "evalSeeds", "logStdMin", "memoryActions"]) expect(k in settings).toBe(false);
  }, 120_000);

  it("splits bodies with at least one for main and each opponent", () => {
    expect(splitBodies(10, 0.5, ["a", "b", "c"])).toEqual({ main: 5, counts: [2, 2, 1] });
    expect(splitBodies(3, 0.9, ["a", "b", "c"])).toEqual({ main: 1, counts: [1, 1] });
    expect(splitBodies(4, 0.5, [])).toEqual({ main: 4, counts: [] });
  });
});
