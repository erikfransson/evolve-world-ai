import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLeaguePool } from "../../src/typescript/src/worker/leaguePool.ts";
import type { CrowdJob, LeaguePool } from "../../src/typescript/src/worker/leaguePool.ts";
import { runSelfPlay, splitBodies } from "../../src/typescript/src/selfPlay.ts";
import type { RoundLog, SelfPlayOptions } from "../../src/typescript/src/selfPlay.ts";

// Tiny worlds: 6 bodies for 6 s on the plains regime, two founders as the league's opponents.
const tiny: Partial<SelfPlayOptions> = { rounds: 2, worlds: 2, regimes: ["plains"], crowd: 6, seconds: 6, founders: "oracle,rammer", snapshotEvery: 1, sampleCap: 0, quiet: true };
const core = (l: RoundLog): Omit<RoundLog, "cpu" | "wall"> => { const { cpu: _c, wall: _w, ...rest } = l; return rest; };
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
    const pool: LeaguePool = {
      play: async (js) => {
        const rs = await inner.play(js);
        js.forEach((j, i) => {
          jobs.push(j);
          const r = rs[i]!;
          ends.push({ ticks: r.ticks, full: r.full, alive: r.outcomes.filter((o) => o.alive && j.world.groups[o.group]!.policy !== null).length, policyBodies: r.rollouts[0]!.length });
        });
        return rs;
      },
      close: () => {},
    };
    const one = await runSelfPlay({ ...tiny, rounds: 1, single: true }, pool);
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
      await runSelfPlay({ ...tiny, seed, rounds: 1 }, { play: async (js) => { seen.push(...js.map((j) => j.world.cast[0]!.x)); return inner.play(js); }, close: () => {} });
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

  it("splits bodies with at least one for main and each opponent", () => {
    expect(splitBodies(10, 0.5, ["a", "b", "c"])).toEqual({ main: 5, counts: [2, 2, 1] });
    expect(splitBodies(3, 0.9, ["a", "b", "c"])).toEqual({ main: 1, counts: [1, 1] });
    expect(splitBodies(4, 0.5, [])).toEqual({ main: 4, counts: [] });
  });
});
