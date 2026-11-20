import { layerSizes, genomeLength } from "../brain.ts";
import { createRng, deriveSeed } from "../rng.ts";
import { BLANK_ENV } from "./env.ts";
import type { Learner } from "./env.ts";
import { SURVIVAL_REWARD } from "./crowdRollout.ts";
import type { BodyRollout, CrowdPolicy } from "./crowdRollout.ts";
import type { CrowdJob, LeaguePool } from "../../worker/leaguePoolCore.ts";
import { createLeague, cyclingIndex, drawWorld, forgettingIndex, loadLeague, memberById, recordUpdates, recordWorld, saveLeague, setTrained, addFixed } from "./league.ts";
import type { BodyRow, League, LeagueConfig } from "./league.ts";
import { LONG_HORIZON_GAMMA, Ppo } from "./ppo.ts";
import type { PpoOptions } from "./ppo.ts";
import { HELD_BASE } from "./trainer.ts";
import { REGIMES, STILL_UPKEEP, buildWorld, configFor, draw, placeGroups } from "./selfplayWorlds.ts";
import type { GroupSpec, Regime } from "./selfplayWorlds.ts";

// The T11 self-play loop without files or threads (selfPlay.ts is its command line, worker/selfPlayRun.ts its Arena tab): one round draws
// `worlds` worlds (regime from `regimes`, opponents from the league), plays them on a pool, runs one Ppo.learn on every main body's samples,
// records the bodies' lives in the league's payoff table and counts one main update. World seeds are a function of the seed and the world
// counter (below HELD_BASE), so a run is deterministic and a resumed run equals an uninterrupted one.

export type CrowdPool = LeaguePool;

export interface CoreOptions {
  worlds: number;
  seed: number;
  regimes: readonly Regime[];
  single: boolean;
  crowd: number; // 0: as drawn
  seconds: number; // 0: as drawn
  gamma: number;
  lambda: number;
  sampleCap: number;
  returnNorm: boolean;
  everyTick: boolean;
  foodReward: number;
  energyShaping: number;
  energyReward: number;
  poisonCost: number;
  epochs: number;
  minibatch: number;
  lr: number;
  criticLr: number;
  hidden: number;
  entropy: number;
  snapshotEvery: number;
}

export const CORE_DEFAULTS: CoreOptions = {
  worlds: 4, seed: 1, regimes: REGIMES, single: false, crowd: 0, seconds: 0,
  gamma: LONG_HORIZON_GAMMA, lambda: 0.995, sampleCap: 16384, returnNorm: false, everyTick: true, foodReward: 0, energyShaping: 0, energyReward: 0, poisonCost: SURVIVAL_REWARD.poisonCost,
  epochs: 2, minibatch: 256, lr: 3e-3, criticLr: 3e-3, hidden: 32, entropy: 0, snapshotEvery: 250,
};

export interface RoundLog {
  round: number;
  updates: number; // main updates so far
  worlds: number;
  samples: number;
  bodies: number; // learning bodies
  mainLife: number; // mean seconds lived by the main's bodies
  mainLifeShare: number; // the same as a share of each episode, so regimes of different length compare
  learnLife: number; // mean seconds lived by the bodies that learned (equals mainLife unless single)
  food: number; // mean food bites per main body
  foodPerMin: number; // main bodies' food bites over their summed minutes lived
  killsPerMin: number; // main bodies' kills over their summed minutes lived (watch for kill farming)
  poisonPerMin: number;
  poison: number; // mean poison bites per main body
  regimes: Record<string, number>;
  opponents: Record<string, number>; // bodies per opponent member
  train: number; // mean return of the learning bodies
  kl: number;
  forgetting: number;
  cycling: number;
  snapshot: string | null;
  cpu: number; // cumulative CPU seconds per thread (the caller fills it in, 0 here)
  wall: number; // seconds of this round
}

export interface FixedMember {
  id: string;
  role: "founder" | "evolved";
  learner: Learner;
}

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

// Splits a drawn world's bodies: main takes selfShare of them (at least 1), the opponents share the rest (each at least 1, extra opponents dropped).
export function splitBodies(crowd: number, selfShare: number, opponents: readonly string[]): { main: number; counts: number[] } {
  const k = Math.min(opponents.length, crowd - 1);
  if (k <= 0) return { main: crowd, counts: [] };
  const main = Math.max(1, Math.min(crowd - k, Math.round(crowd * selfShare)));
  const rest = crowd - main;
  return { main, counts: Array.from({ length: k }, (_, i) => Math.floor(rest / k) + (i < rest % k ? 1 : 0)) };
}

export interface CoreState {
  ppo: ReturnType<Ppo["save"]>;
  league: unknown;
  rng: number;
  worldCounter: number;
  round: number;
}

export class SelfPlayCore {
  readonly ppo: Ppo;
  readonly start: Learner;
  league: League;
  round = 0;
  private readonly o: CoreOptions;
  private readonly pool: CrowdPool;
  private readonly rng: ReturnType<typeof createRng>;
  private worldCounter = 0;

  constructor(o: CoreOptions, start: Learner, fixed: readonly FixedMember[], pool: CrowdPool) {
    this.o = o;
    this.start = start;
    this.pool = pool;
    this.rng = createRng(deriveSeed(o.seed, 0x5e1f));
    const sizes = layerSizes(configFor(draw("plains", 1)), start.plan);
    if (start.genome.length !== genomeLength(sizes)) throw new Error("the start's genome does not fit its plan");
    const lcfg: Partial<LeagueConfig> = { snapshotEvery: o.snapshotEvery };
    this.league = createLeague(lcfg);
    setTrained(this.league, "main", start);
    for (const m of fixed) addFixed(this.league, m.id, m.role, m.learner);
    const ppoOptions: Partial<PpoOptions> = { epochs: o.epochs, minibatch: o.minibatch, lr: o.lr, criticLr: o.criticLr, criticHidden: o.hidden, entropy: o.entropy, sampleCap: o.sampleCap, returnNorm: o.returnNorm, repeat: 3 };
    this.ppo = new Ppo([BLANK_ENV], start, sizes, ppoOptions, o.seed, null, null);
  }

  // The trained learner as it is now.
  learner(): Learner {
    return { plan: this.start.plan, genome: Float32Array.from(this.ppo.theta) };
  }

  save(): CoreState {
    return { ppo: this.ppo.save(), league: saveLeague(this.league), rng: this.rng.state, worldCounter: this.worldCounter, round: this.round };
  }

  load(saved: CoreState, glen: (plan: Learner["plan"]) => number): void {
    this.league = loadLeague(saved.league, glen);
    this.ppo.load(saved.ppo);
    this.rng.state = saved.rng;
    this.worldCounter = saved.worldCounter;
    this.round = saved.round;
  }

  // One round: draw, play, learn, record.
  async play(): Promise<RoundLog> {
    const { o, rng, league: live } = this;
    const t0 = performance.now();
    const start = this.start;
    const policy: CrowdPolicy = { theta: Float32Array.from(this.ppo.theta), critic: Float32Array.from(this.ppo.save().critic), logStd: Float64Array.from(this.ppo.logStd), criticHidden: o.hidden };
    // Draw every world of the round first (the rng order does not depend on the play).
    const jobs: CrowdJob[] = [];
    const meta: { regime: Regime; names: string[]; seconds: number }[] = [];
    for (let i = 0; i < o.worlds; i++) {
      const seed = 1 + ((deriveSeed(o.seed, this.worldCounter++) >>> 0) % (HELD_BASE - 1));
      if (seed >= HELD_BASE) throw new Error("world seeds ran into the held-out range");
      const regime = o.regimes[Math.min(o.regimes.length - 1, Math.floor(rng.next() * o.regimes.length))]!;
      const w = draw(regime, seed);
      const crowd = o.crowd > 0 ? o.crowd : w.crowd;
      const d = { ...w, crowd, seconds: o.seconds > 0 ? o.seconds : w.seconds };
      const lw = drawWorld(live, () => rng.next());
      if (lw.kind !== "main") throw new Error("exploiter worlds are not trained yet");
      const { main, counts } = splitBodies(crowd, lw.selfShare, lw.opponents);
      const mainLearner = memberById(live, "main")!.learner!;
      const groups: GroupSpec[] = o.single
        ? [{ name: "main", count: 1, policy: 0, learner: mainLearner }, ...(main > 1 ? [{ name: "main", count: main - 1, policy: 0, learner: mainLearner }] : [])]
        : [{ name: "main", count: main, policy: 0, learner: mainLearner }];
      counts.forEach((n, i) => groups.push({ name: lw.opponents[i]!, count: n, policy: null, learner: memberById(live, lw.opponents[i]!)!.learner! }));
      placeGroups(d, groups.map((g) => g.count)); // fails early on a bad split
      jobs.push({ world: buildWorld(d, groups), task: { noiseSeed: deriveSeed(o.seed, 0x7a51, seed), policies: [policy], repeat: 3, gamma: o.gamma, lambda: o.lambda, everyTick: o.everyTick, ...(o.foodReward || o.energyShaping || o.energyReward || o.poisonCost !== SURVIVAL_REWARD.poisonCost ? { reward: { ...SURVIVAL_REWARD, poisonCost: o.poisonCost, food: o.foodReward, energyPotential: (o.energyShaping * SURVIVAL_REWARD.perMinute) / (60 * STILL_UPKEEP), energyReward: (o.energyReward * SURVIVAL_REWARD.perMinute) / (60 * STILL_UPKEEP) } } : {}) } });
      meta.push({ regime, names: groups.map((g) => g.name), seconds: d.seconds });
    }
    const results = await this.pool.play(jobs);
    const rollouts: BodyRollout[] = [];
    const lives: number[] = [], shares: number[] = [], learnLives: number[] = [], foods: number[] = [], poisons: number[] = [];
    let kills = 0;
    const regimes: Record<string, number> = {};
    const opponents: Record<string, number> = {};
    results.forEach((r, i) => {
      const m = meta[i]!;
      regimes[m.regime] = (regimes[m.regime] ?? 0) + 1;
      const kept = r.rollouts[0]!.filter((b) => !o.single || b.group === 0); // single: only the first body learns
      rollouts.push(...kept);
      const rows: BodyRow[] = [];
      const learning = new Set(kept.map((b) => b.id));
      for (const b of r.outcomes) {
        const name = m.names[b.group]!;
        rows.push({ member: name, life: b.life });
        if (name === "main") {
          lives.push(b.life);
          shares.push(b.life / m.seconds);
          foods.push(b.food);
          poisons.push(b.poison);
          kills += b.kills;
          if (learning.has(b.id)) learnLives.push(b.life);
        } else opponents[name] = (opponents[name] ?? 0) + 1;
      }
      recordWorld(live, rows);
    });
    const step = this.ppo.learn(rollouts);
    const ev = recordUpdates(live, "main", 1, { plan: start.plan, genome: Float32Array.from(this.ppo.theta) });
    this.round++;
    const minutes = sum(lives) / 60;
    return {
      round: this.round, updates: live.mainUpdates, worlds: o.worlds, samples: rollouts.reduce((s, b) => s + b.logp.length, 0), bodies: rollouts.length,
      mainLife: mean(lives), mainLifeShare: mean(shares), learnLife: mean(learnLives), food: mean(foods), poison: mean(poisons), foodPerMin: sum(foods) / minutes, killsPerMin: kills / minutes, poisonPerMin: sum(poisons) / minutes, regimes, opponents,
      train: step.train, kl: this.ppo.lastKl, forgetting: forgettingIndex(live).index, cycling: cyclingIndex(live).index, snapshot: ev.snapshot, cpu: 0, wall: (performance.now() - t0) / 1000,
    };
  }
}
