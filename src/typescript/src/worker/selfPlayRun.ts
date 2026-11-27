import type { Founder } from "../live/founders.ts";
import type { PoolEntry } from "../sim/seedPool.ts";
import type { Library } from "../sim/rl/env.ts";
import { EVAL_SEED_OFFSET, foundersEnvs, heldScore } from "../sim/rl/heldScore.ts";
import { missingFounders, serialiseLearner } from "../sim/rl/library.ts";
import { standings } from "../sim/rl/league.ts";
import { CORE_DEFAULTS, SelfPlayCore } from "../sim/rl/selfplayCore.ts";
import type { CoreOptions, CrowdPool, FixedMember } from "../sim/rl/selfplayCore.ts";
import { ALL_REGIMES, REGIMES } from "../sim/rl/selfplayWorlds.ts";
import { Pacer, gentleController } from "./pacer.ts";
import type { DutyController } from "./pacer.ts";
import { HELD_EVERY_DEFAULT, HELD_SEEDS_DEFAULT } from "./selfPlayProtocol.ts";
import type { SelfPlayIn, SelfPlayOut, SelfPlaySettings } from "./selfPlayProtocol.ts";

// One self-play run of the Arena's Self-play tab: rounds of crowd worlds with PPO updates (sim/rl/selfplayCore.ts), a held-out check
// against the Live founders every few rounds, and the best learner by that check kept. Pause waits between rounds.
// Kept apart from the worker's messaging so it runs and is tested in Node with an in-process pool.

export type Start = Extract<SelfPlayIn, { type: "start" }>;
export type Post = (msg: SelfPlayOut) => void;
export interface Assets {
  pool: PoolEntry[] | null;
  library: Library; // with the founders (withFounders), for the held-out check's rivals
  founders: Founder[];
}

const CONFIRM_SEED_OFFSET = EVAL_SEED_OFFSET + 1000; // a second, disjoint seed block: a new best must also beat the old one here
const LEAGUE_EVERY = 5; // rounds between league standings, and at every new snapshot

const clamp = (v: unknown, lo: number, hi: number, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);

// The tab's settings kept within the form's ranges, so a bad message cannot stall or blow up training.
export function coreOptions(s: SelfPlaySettings, seed: number): CoreOptions {
  const d = CORE_DEFAULTS;
  const regimes = ALL_REGIMES.filter((r) => s.regimes?.includes(r));
  return {
    ...d,
    seed: Math.floor(clamp(seed, 0, 0x7fffffff, 1)),
    regimes: regimes.length ? regimes : REGIMES,
    worlds: Math.round(clamp(s.worlds, 1, 16, 4)),
    lr: clamp(s.lr, 1e-5, 0.03, 3e-3),
    criticLr: clamp(s.criticLr, 1e-5, 0.03, 3e-3),
    epochs: Math.round(clamp(s.epochs, 1, 8, 4)),
    gamma: clamp(s.gamma, 0.9, 0.9999, 0.995),
    lambda: clamp(s.lambda, 0.5, 1, 0.95),
    foodReward: clamp(s.foodReward, 0, 5, 0),
    killReward: clamp(s.killReward, 0, 5, 0),
    poisonCost: clamp(s.poisonCost, 0, 5, d.poisonCost),
    snapshotEvery: Math.round(clamp(s.snapshotEvery, 10, 5000, d.snapshotEvery)),
    entropy: clamp(s.entropy, 0, 0.1, 0),
    crowd: Math.round(clamp(s.crowd, 0, 60, 0)),
    seconds: clamp(s.seconds, 0, 300, 0),
    sampleCap: Math.round(clamp(s.sampleCap, 0, 200000, d.sampleCap)),
    minibatch: Math.round(clamp(s.minibatch, 64, 4096, d.minibatch)),
    lrDecay: Math.round(clamp(s.lrDecay, 0, 100000, 0)),
    lrEnd: clamp(s.lrEnd, 0.01, 1, 1),
    anchor: clamp(s.anchor, 0, 0.1, 0),
    criticWarmup: Math.round(clamp(s.criticWarmup, 0, 200, 0)),
  };
}

export class SelfPlayRun {
  private readonly start: Start;
  private readonly post: Post;
  private readonly pool: CrowdPool & { close(): void };
  private readonly assets: Assets;
  private gate: { wait: Promise<void>; open: () => void } | null = null; // set while paused
  private stopped = false;
  private readonly pacer = new Pacer();
  private gentle: DutyController | null = null;

  constructor(start: Start, assets: Assets, pool: CrowdPool & { close(): void }, post: Post) {
    this.start = start;
    this.post = post;
    this.assets = assets;
    this.pool = pool;
    if (start.gentle) this.setGentle(true);
  }

  pause(): void {
    if (this.gate || this.stopped) return;
    let open = (): void => {};
    const wait = new Promise<void>((done) => (open = done));
    this.gate = { wait, open };
  }

  resume(): void {
    this.gate?.open();
    this.gate = null;
  }

  setGentle(on: boolean): void {
    this.gentle = on ? (this.gentle ?? gentleController()) : null;
  }

  // Ends the run after the round in progress; a run in a pause wakes up to end.
  stop(): void {
    this.stopped = true;
    this.resume();
  }

  private fixed(): FixedMember[] {
    if (!this.start.leagueFounders) return [];
    return this.assets.founders.map((f) => ({ id: `founder:${f.id}`, role: "founder" as const, learner: { plan: f.plan, genome: Float32Array.from(f.genome) } }));
  }

  async run(): Promise<void> {
    try {
      await this.loop();
    } finally {
      this.pool.close();
    }
  }

  private async loop(): Promise<void> {
    const { learner, settings, seed, rounds } = this.start;
    const evalEvery = Math.round(clamp(this.start.heldEvery, 1, 1000, HELD_EVERY_DEFAULT));
    const evalSeeds = Math.round(clamp(this.start.heldSeeds, 1, 32, HELD_SEEDS_DEFAULT));
    const startLearner = { plan: learner.plan, genome: Float32Array.from(learner.genome) };
    const { pool, library } = this.assets;
    // The core's held-out check (every evalEvery rounds, one update each), scored on this thread.
    const core = new SelfPlayCore({ ...coreOptions(settings, seed), evalEvery, evalSeeds }, startLearner, this.fixed(), this.pool, { score: async (l, n) => heldScore(l, n, pool, library), confirm: async (l, n, bar) => heldScore(l, n, pool, library, CONFIRM_SEED_OFFSET).survival > bar });
    const missing = missingFounders(foundersEnvs().map((e) => e.env), library);
    if (missing.length) this.post({ type: "note", message: `The Live founders did not load, so ${missing.map((k) => k.slice(8)).join(", ")} rivals in the held-out check are random creatures.` });
    if (!this.stopped) { // a stop before the first round also skips the start's check
      const startScore = (await core.check()).heldOut; // the start is the first best
      this.post({ type: "ready", held: startScore, members: core.league.members.length, poolMissing: pool === null, foundersMissing: this.assets.founders.length === 0 });
      this.post({ type: "learner", round: 0, which: "best", learner: serialiseLearner(startLearner) });
    }
    const limit = Math.max(0, Math.floor(rounds));
    while (!this.stopped && (limit === 0 || core.round < limit)) {
      if (this.gate) await this.gate.wait;
      if (this.stopped) break;
      this.pacer.began();
      const began = performance.now();
      const log = await core.play();
      this.post({ type: "round", log });
      if (log.snapshot || log.round % LEAGUE_EVERY === 0) this.postLeague(core, log.round);
      if (log.heldOut) {
        this.post({ type: "held", round: log.round, score: log.heldOut, best: log.best === true });
        if (log.best) this.post({ type: "learner", round: log.round, which: "best", learner: serialiseLearner(core.learner()) });
        this.post({ type: "learner", round: log.round, which: "latest", learner: serialiseLearner(core.learner()) });
      }
      if (this.gentle) this.pacer.finished(began, this.gentle.duty());
      await new Promise((done) => setTimeout(done, this.gentle ? this.pacer.wait() : 0)); // lets pause and stop messages in; with Gentle on CPU also idles
    }
    this.post({ type: "learner", round: core.round, which: "latest", learner: serialiseLearner(core.learner()) });
    this.post({ type: "done", round: core.round });
  }

  private postLeague(core: SelfPlayCore, round: number): void {
    const role = new Map(core.league.members.map((m) => [m.id, m.role]));
    this.post({ type: "league", round, rows: standings(core.league).filter((s) => role.get(s.id) !== "exploiter").map((s) => ({ ...s, role: role.get(s.id) ?? "" })) }); // the exploiter is not trained yet and never plays
  }
}
