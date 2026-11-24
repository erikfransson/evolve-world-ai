import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSelfPlay } from "../../src/typescript/src/selfPlay.ts";
import type { SelfPlayOptions } from "../../src/typescript/src/selfPlay.ts";

const tiny: Partial<SelfPlayOptions> = { rounds: 3, worlds: 2, regimes: ["plains"], crowd: 6, seconds: 6, founders: "oracle,rammer", snapshotEvery: 1, sampleCap: 0, quiet: true };
const dir = mkdtempSync(join(tmpdir(), "selfplay-avg-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("selfPlay --avg-every --avg-keep", () => {
  it("trains bit-identically with and without the average", async () => {
    const a = await runSelfPlay(tiny);
    const b = await runSelfPlay({ ...tiny, avgEvery: 1, avgKeep: 2 });
    expect(Array.from(b.learner.genome)).toEqual(Array.from(a.learner.genome));
  }, 120_000);

  it("writes <n>-avg.json next to the checkpoint, the mean of the last K snapshots", async () => {
    const ckptDir = join(dir, "c");
    await runSelfPlay({ ...tiny, rounds: 1, avgEvery: 1, avgKeep: 3, ckpt: [0.001], ckptDir });
    const ck = JSON.parse(readFileSync(join(ckptDir, "0.001.json"), "utf8")) as { genome: number[] };
    const av = JSON.parse(readFileSync(join(ckptDir, "0.001-avg.json"), "utf8")) as { genome: number[] };
    expect(av.genome).toEqual(ck.genome); // one snapshot so far: the average is the checkpoint
    const none = join(dir, "n");
    await runSelfPlay({ ...tiny, rounds: 1, ckpt: [0.001], ckptDir: none });
    expect(existsSync(join(none, "0.001-avg.json"))).toBe(false);
  }, 120_000);

  it("keeps the last K snapshots and resumes to the same average", async () => {
    const state = join(dir, "s.json");
    await runSelfPlay({ ...tiny, avgEvery: 1, avgKeep: 2, state, chunk: 1e-9 });
    const saved = JSON.parse(readFileSync(state, "utf8")) as { avg: number[][] };
    expect(saved.avg.length).toBe(1);
    await runSelfPlay({ ...tiny, avgEvery: 1, avgKeep: 2, state });
    const done = JSON.parse(readFileSync(state, "utf8")) as { avg: number[][] };
    expect(done.avg.length).toBe(2); // 3 snapshots, the oldest dropped
    const whole = join(dir, "w.json");
    await runSelfPlay({ ...tiny, avgEvery: 1, avgKeep: 2, state: whole });
    expect((JSON.parse(readFileSync(whole, "utf8")) as { avg: number[][] }).avg).toEqual(done.avg);
    await expect(runSelfPlay({ ...tiny, avgEvery: 2, avgKeep: 2, state })).rejects.toThrow(/cannot resume/);
  }, 240_000);
});
