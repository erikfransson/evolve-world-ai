import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLeaguePool } from "../../src/typescript/src/worker/leaguePool.ts";
import type { CrowdJob, LeaguePool } from "../../src/typescript/src/worker/leaguePool.ts";
import type { CrowdResult } from "../../src/typescript/src/sim/rl/crowdRollout.ts";
import { runSelfPlay } from "../../src/typescript/src/selfPlay.ts";
import type { RoundLog, SelfPlayOptions } from "../../src/typescript/src/selfPlay.ts";
import { HUNT, dummiesOf, draw } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";

// The end-of-episode bootstrap, the time-blind critic, hunt dummy energy ranges and the kill-reward scope.

const tiny: Partial<SelfPlayOptions> = { rounds: 2, worlds: 2, regimes: ["plains"], crowd: 6, seconds: 6, founders: "oracle,rammer", snapshotEvery: 1, sampleCap: 0, quiet: true };
const core = (l: RoundLog): Omit<RoundLog, "cpu" | "wall" | "learnSec" | "playSec" | "evalSec"> => { const { cpu: _c, wall: _w, learnSec: _l, playSec: _p, evalSec: _e, ...rest } = l; return rest; };
const dir = mkdtempSync(join(tmpdir(), "selfplayboot-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A pool that records every job and result it plays.
function spy(): { pool: LeaguePool; jobs: CrowdJob[]; results: CrowdResult[] } {
  const inner = createLeaguePool(1);
  const jobs: CrowdJob[] = [], results: CrowdResult[] = [];
  const pool: LeaguePool = { play: async (js) => { const rs = await inner.play(js); jobs.push(...js); results.push(...rs); return rs; }, close: () => inner.close() };
  return { pool, jobs, results };
}
const criticTimeColumn = (file: string): number[] => {
  const s = JSON.parse(readFileSync(file, "utf8")) as { ppo: { critic: number[] } };
  const inputs = (s.ppo.critic.length - 65) / 32; // layers [inputs, 32, 1]: 32 x inputs + 32 + 32 + 1 values
  return Array.from({ length: 32 }, (_, h) => s.ppo.critic[h * inputs + inputs - 1]!);
};

describe("selfPlay end bootstrap, critic time, hunt ranges, kill scope", () => {
  it("defaults, given explicitly, reproduce a run without the flags, and the state settings stay as old ones", async () => {
    const a = await runSelfPlay(tiny);
    const state = join(dir, "defaults.json");
    const b = await runSelfPlay({ ...tiny, state, endBootstrap: true, criticTime: true, endEnergy: 0.5, killScope: "all" });
    expect(b.logs.map(core)).toEqual(a.logs.map(core));
    expect(Array.from(b.learner.genome)).toEqual(Array.from(a.learner.genome));
    const settings = (JSON.parse(readFileSync(state, "utf8")) as { settings: Record<string, unknown> }).settings;
    for (const k of ["endBootstrap", "criticTime", "endEnergy", "killScope", "huntPrey", "huntDecoy"]) expect(settings).not.toHaveProperty(k);
    expect(await runSelfPlay({ ...tiny, state, rounds: 3 })).toMatchObject({ rounds: 3 }); // resumes
  }, 180_000);

  it("end-bootstrap off gives zero bootstrap at the cap while the critic's end value is still logged", async () => {
    const on = spy(), off = spy();
    const a = await runSelfPlay({ ...tiny, rounds: 1 }, on.pool);
    const b = await runSelfPlay({ ...tiny, rounds: 1, endBootstrap: false }, off.pool);
    const survivors = (rs: CrowdResult[]): { boot: number; vEnd: number }[] => rs.flatMap((r) => r.rollouts[0]!.filter((x) => x.vEnd !== 0));
    expect(on.results.some((r) => r.full)).toBe(true);
    expect(survivors(on.results).length).toBeGreaterThan(0);
    for (const x of survivors(on.results)) expect(x.boot).toBe(x.vEnd);
    expect(survivors(off.results).length).toBeGreaterThan(0);
    for (const x of survivors(off.results)) expect(x.boot).toBe(0);
    for (const r of off.results) for (const x of r.rollouts[0]!) expect(x.boot).toBe(0);
    expect(a.logs[0]!.bootMean).not.toBe(0);
    expect(b.logs[0]!.bootMean).not.toBe(0); // the diagnostic is the same value the bootstrap would have used
    expect(Number.isFinite(b.logs[0]!.evMid)).toBe(true);
    expect(Array.from(b.learner.genome)).not.toEqual(Array.from(a.learner.genome)); // the advantages differ, so the update does
  }, 180_000);

  it("critic-time off keeps the critic's time-left weights at 0 through training and a resume, on keeps them learning", async () => {
    const off = join(dir, "off.json"), on = join(dir, "on.json");
    await runSelfPlay({ ...tiny, state: off, criticTime: false });
    await runSelfPlay({ ...tiny, state: on });
    expect(criticTimeColumn(off).every((w) => w === 0)).toBe(true);
    expect(criticTimeColumn(on).some((w) => w !== 0)).toBe(true);
    await runSelfPlay({ ...tiny, state: off, criticTime: false, rounds: 3 });
    expect(criticTimeColumn(off).every((w) => w === 0)).toBe(true);
    expect(existsSync(off)).toBe(true);
  }, 240_000);

  it("hunt ranges draw each dummy's energy inside the range, deterministically, and leave the fixed energies without them", () => {
    const w = draw("hunt", 5);
    const fixed = dummiesOf(w);
    expect(fixed.filter((d) => w.prey!.includes(d.k)).every((d) => d.energy === HUNT.preyEnergy)).toBe(true);
    const ranged = { ...w, huntRange: { prey: [10, 40] as [number, number], decoy: [100, 300] as [number, number] } };
    const d = dummiesOf(ranged);
    expect(dummiesOf(ranged)).toEqual(d);
    expect(d.map((x) => x.k)).toEqual(fixed.map((x) => x.k));
    const prey = d.filter((x) => w.prey!.includes(x.k)).map((x) => x.energy), decoy = d.filter((x) => w.decoys!.includes(x.k)).map((x) => x.energy);
    expect(prey.length).toBeGreaterThan(2);
    expect(prey.every((e) => e >= 10 && e <= 40)).toBe(true);
    expect(decoy.every((e) => e >= 100 && e <= 300)).toBe(true);
    expect(new Set(prey).size).toBeGreaterThan(1);
    expect(dummiesOf({ ...ranged, seed: 6 }).map((x) => x.energy)).not.toEqual(d.map((x) => x.energy));
  });

  it("hunt ranges reach the played world's dummies, in hunt worlds only", async () => {
    const s = spy();
    await runSelfPlay({ ...tiny, rounds: 1, worlds: 3, regimes: ["hunt"], crowd: 14, seconds: 4, huntPrey: [10, 40], huntDecoy: [100, 300] }, s.pool);
    const hunts = s.jobs.filter((j) => j.world.groups.some((g) => g.name === "dummy"));
    expect(hunts.length).toBeGreaterThan(0);
    for (const j of hunts) {
      const n = j.world.groups[j.world.groups.length - 1]!.count;
      const e = j.world.cast.slice(-n).map((m) => m.energy ?? NaN);
      expect(e.every((x) => (x >= 10 && x <= 40) || (x >= 100 && x <= 300))).toBe(true);
      expect(e.some((x) => x !== HUNT.preyEnergy && x !== HUNT.decoyEnergy)).toBe(true);
    }
  }, 120_000);

  it("kill-scope hunt pays no kill reward outside hunt worlds, all pays it everywhere", async () => {
    const o = { ...tiny, rounds: 1, worlds: 2, crowd: 12, seconds: 3, killReward: 0.36 };
    const kills = async (regime: "hunt" | "plains", scope: "all" | "hunt"): Promise<number[]> => {
      const s = spy();
      await runSelfPlay({ ...o, regimes: [regime], killScope: scope }, s.pool);
      return s.jobs.map((j) => j.task.reward?.kill ?? 0);
    };
    expect(await kills("hunt", "hunt")).toEqual([0.36, 0.36]);
    expect(await kills("plains", "hunt")).toEqual([0, 0]);
    expect(await kills("plains", "all")).toEqual([0.36, 0.36]);
  }, 120_000);

  it("end-energy sets the survivor bonus", async () => {
    const s = spy();
    await runSelfPlay({ ...tiny, rounds: 1, endEnergy: 0 }, s.pool);
    for (const j of s.jobs) expect(j.task.reward?.endEnergy).toBe(0);
  }, 120_000);
});
