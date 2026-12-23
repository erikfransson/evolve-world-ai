import { layerSizes, genomeLength } from "../brain.ts";
import { createRng, deriveSeed } from "../rng.ts";
import { BLANK_ENV } from "./env.ts";
import type { Learner } from "./env.ts";
import { SURVIVAL_REWARD } from "./crowdRollout.ts";
import type { BodyRollout, CrowdJob, CrowdPolicy, CrowdResult } from "./crowdRollout.ts";
import { createLeague, cyclingIndex, drawWorld, forgettingIndex, loadLeague, memberById, recordUpdates, recordWorld, saveLeague, setTrained, addFixed } from "./league.ts";
import type { BodyRow, League, LeagueConfig } from "./league.ts";
import { averageLearners } from "./average.ts";
import { LONG_HORIZON_GAMMA, Ppo } from "./ppo.ts";
import type { PpoOptions } from "./ppo.ts";
import { HELD_BASE } from "./trainer.ts";
import type { HeldScore } from "./heldScore.ts";
import { DUMMY, HUNT, REGIMES, STILL_UPKEEP, buildWorld, configFor, draw, dummiesOf, placeGroups } from "./selfplayWorlds.ts";
import type { GroupSpec, Regime } from "./selfplayWorlds.ts";

// The T11 self-play loop without files or threads (selfPlay.ts is its command line, worker/selfPlayRun.ts its Arena tab): one round draws
// `worlds` worlds (regime from `regimes`, opponents from the league), plays them on a pool, runs one Ppo.learn on every main body's samples,
// records the bodies' lives in the league's payoff table and counts one main update. World seeds are a function of the seed and the world
// counter (below HELD_BASE), so a run is deterministic and a resumed run equals an uninterrupted one.

// Plays the worlds and returns their results in job order; lateCritic stands in for the policies' null critics (worker/leaguePool.ts).
export interface CrowdPool {
  play(jobs: readonly CrowdJob[], lateCritic?: Promise<Float32Array>): Promise<CrowdResult[]>;
}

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
  killReward: number;
  energyShaping: number;
  energyReward: number;
  poisonCost: number;
  epochs: number;
  minibatch: number;
  lr: number;
  criticLr: number;
  hidden: number;
  entropy: number;
  lrDecay: number; // main updates over which the lr falls to lrEnd x lr, 0: constant
  lrEnd: number;
  logStdMin?: number; // floor of the policy's log-std (unset: Ppo's default -1)
  anchor: number; // decay of the policy weights toward the start genome, 0: off
  evalEvery: number; // main updates between held-out checks (needs a score function), 0: none
  evalSeeds: number;
  snapshotEvery: number;
  avgEvery: number; // main updates between the weight snapshots of the running average, 0: none
  avgKeep: number; // snapshots the average takes (the last K)
  // Optional, so older callers and saved settings stay as they were (defaults keep the original behaviour):
  endBootstrap?: boolean; // false: a body alive at the time cap ends on 0, not on V(s_T) (default true)
  criticTime?: boolean; // false: the critic does not see the time left (default true)
  endEnergy?: number; // reward at the cap per body, x min(1, energy / 300) (default SURVIVAL_REWARD.endEnergy)
  huntPrey?: [number, number]; // hunt dummies' start energy ranges (default the fixed HUNT values)
  huntDecoy?: [number, number];
  killScope?: "all" | "hunt"; // hunt: the kill reward is paid only in hunt worlds (default all)
  criticWarmup?: number; // first K rounds update the critic only (policy frozen, still playing); main updates, lr decay, checks and averaging count policy updates (default 0)
  memoryActions?: boolean; // the memory targets are sampled actions that PPO trains (PpoOptions.memoryActions, default off)
}

export const CORE_DEFAULTS: CoreOptions = {
  worlds: 4, seed: 1, regimes: REGIMES, single: false, crowd: 0, seconds: 0,
  gamma: LONG_HORIZON_GAMMA, lambda: 0.995, sampleCap: 16384, returnNorm: false, everyTick: true, foodReward: 0, killReward: 0, energyShaping: 0, energyReward: 0, poisonCost: SURVIVAL_REWARD.poisonCost,
  epochs: 2, minibatch: 256, lr: 3e-3, criticLr: 3e-3, hidden: 32, entropy: 0, lrDecay: 0, lrEnd: 1, anchor: 0, evalEvery: 0, evalSeeds: 16, snapshotEvery: 250, avgEvery: 0, avgKeep: 0,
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
  thrust: number; // mean sampled thrust (tanh) of the learning bodies' decisions
  brake: number; // share of those decisions with thrust below -0.5
  turnSat?: number; // share of those decisions with the sampled pre-tanh turn |z| > 2
  thrustSat?: number; // the same for thrust
  killsPerMin: number; // main bodies' kills over their summed minutes lived (watch for kill farming)
  poisonPerMin: number;
  poison: number; // mean poison bites per main body
  regimes: Record<string, number>;
  opponents: Record<string, number>; // bodies per opponent member
  train: number; // mean return of the learning bodies
  kl: number;
  lr: number; // policy lr of this update
  logStd: number[];
  explainedVar: number; // critic on this update's returns, before the update
  clipFrac: number;
  gradNorm: number;
  saturated: number[]; // share of hidden units with |activation| > SAT_ACT, per hidden layer
  thetaNorm: number; // L2 norm of the policy weights after the update
  learnSec: number; // wall seconds of the update. With a critic runner only the policy's half, as the critic trains during the next round's play
  playSec?: number; // wall seconds of the worlds' play (pool.play)
  evalSec?: number; // wall seconds of the held-out check this round (0 when none)
  heldOut?: HeldScore; // the held-out check after this update (evalEvery)
  warmup?: boolean; // a critic-only round (criticWarmup): the policy did not move
  best?: boolean; // that check is the best so far
  bootMean?: number; // mean critic V at the time cap over the bodies alive then (used as the bootstrap only with endBootstrap)
  evMid?: number; // critic explained variance on this update's samples with more than 10% of the episode left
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

export const CHECK_VERSION = 1; // bump when the held-out check changes what its scores mean

export interface CoreState {
  ppo: ReturnType<Ppo["save"]>;
  league: unknown;
  rng: number;
  worldCounter: number;
  round: number;
  best?: number | null; // best held-out survival so far, saved only with evalEvery
  bestConfirm?: number; // that learner's survival on the confirm hook's seeds (absent without the hook and in older states)
  checkVersion?: number; // the held-out check that scored best (absent: before the founders-rival check, so best is stale)
  avg?: number[][]; // the average's weight snapshots, saved only with avgEvery
}

// What the held-out check needs from its host: how to score a learner, and what to do with a new best.
export interface CheckHooks {
  score: (l: Learner, seeds: number) => Promise<HeldScore>;
  confirm?: (l: Learner, seeds: number) => Promise<number>; // survival on a second seed block, where a candidate must beat the best learner too; the maximum over many checks on one block is noise
  onBest?: (l: Learner) => void;
}

export class SelfPlayCore {
  readonly ppo: Ppo;
  readonly start: Learner;
  league: League;
  round = 0;
  best: number | null = null; // best held-out survival so far
  private bestConfirm: number | null = null; // the same learner's score by the confirm hook; null: unknown, so the next learner to beat best is taken and sets it
  private readonly hooks: CheckHooks | undefined;
  private readonly o: CoreOptions;
  private readonly pool: CrowdPool;
  private readonly rng: ReturnType<typeof createRng>;
  private worldCounter = 0;
  private avgRing: Float32Array[] = []; // weight snapshots taken every avgEvery main updates, the last avgKeep

  constructor(o: CoreOptions, start: Learner, fixed: readonly FixedMember[], pool: CrowdPool, hooks?: CheckHooks) {
    this.o = o;
    this.hooks = hooks;
    if (o.evalEvery > 0 && !hooks) throw new Error("evalEvery needs a score function");
    if (o.evalEvery > 0 && o.evalSeeds < 1) throw new Error("--eval-seeds must be at least 1");
    if (!(o.lrEnd > 0 && o.lrEnd <= 1)) throw new Error("--lr-end must be in (0, 1]");
    if ((o.avgEvery > 0) !== (o.avgKeep > 0)) throw new Error("--avg-every and --avg-keep go together");
    this.start = start;
    this.pool = pool;
    this.rng = createRng(deriveSeed(o.seed, 0x5e1f));
    const sizes = layerSizes(configFor(draw("plains", 1)), start.plan);
    if (start.genome.length !== genomeLength(sizes)) throw new Error("the start's genome does not fit its plan");
    const lcfg: Partial<LeagueConfig> = { snapshotEvery: o.snapshotEvery };
    this.league = createLeague(lcfg);
    setTrained(this.league, "main", start);
    for (const m of fixed) addFixed(this.league, m.id, m.role, m.learner);
    const ppoOptions: Partial<PpoOptions> = { epochs: o.epochs, minibatch: o.minibatch, lr: o.lr, criticLr: o.criticLr, criticHidden: o.hidden, ...(o.criticTime === false ? { criticTime: false } : {}), entropy: o.entropy, sampleCap: o.sampleCap, returnNorm: o.returnNorm, repeat: 3, diag: true, ...(o.anchor ? { anchor: o.anchor } : {}), ...(o.logStdMin !== undefined ? { logStdMin: o.logStdMin } : {}), ...(o.memoryActions ? { memoryActions: true } : {}), ...(o.criticWarmup ? { criticWarmup: o.criticWarmup } : {}) };
    this.ppo = new Ppo([BLANK_ENV], start, sizes, ppoOptions, o.seed, null, null);
  }

  // The trained learner as it is now.
  learner(): Learner {
    return { plan: this.start.plan, genome: Float32Array.from(this.ppo.theta) };
  }

  // With a critic runner: call ppo.critic.settle() first.
  save(): CoreState {
    return { ppo: this.ppo.save(), league: saveLeague(this.league), rng: this.rng.state, worldCounter: this.worldCounter, round: this.round, ...(this.o.evalEvery > 0 ? { best: this.best, ...(this.bestConfirm === null ? {} : { bestConfirm: this.bestConfirm }), checkVersion: CHECK_VERSION } : {}), ...(this.o.avgEvery > 0 ? { avg: this.avgRing.map((t) => Array.from(t)) } : {}) };
  }

  load(saved: CoreState, glen: (plan: Learner["plan"]) => number): void {
    this.league = loadLeague(saved.league, glen);
    this.ppo.load(saved.ppo);
    this.rng.state = saved.rng;
    this.worldCounter = saved.worldCounter;
    this.round = saved.round;
    this.best = (saved.checkVersion ?? 0) >= CHECK_VERSION ? saved.best ?? null : null; // an older check scored a different thing: the next check sets a new best
    this.bestConfirm = this.best === null ? null : saved.bestConfirm ?? null;
    this.avgRing = (saved.avg ?? []).map((t) => Float32Array.from(t));
  }

  // The mean of the weight snapshots (the last avgKeep, one every avgEvery main updates), or null before the first.
  averaged(): Learner | null {
    if (this.avgRing.length === 0) return null;
    const l = averageLearners(this.avgRing.map((genome) => ({ plan: this.start.plan, genome })));
    return typeof l === "string" ? null : l;
  }

  // The held-out check of the learner as it is: its scores, and whether they are the best so far (then onBest gets the learner).
  async check(): Promise<{ heldOut: HeldScore; best: boolean }> {
    const l = this.learner();
    const heldOut = await this.hooks!.score(l, this.o.evalSeeds);
    if (this.best !== null && !(heldOut.survival > this.best)) return { heldOut, best: false };
    const second = (await this.hooks!.confirm?.(l, this.o.evalSeeds)) ?? null;
    const best = this.best === null || this.bestConfirm === null || (second !== null && second > this.bestConfirm);
    if (best) {
      this.best = heldOut.survival;
      this.bestConfirm = second;
      this.hooks!.onBest?.(l);
    }
    return { heldOut, best };
  }

  // One round: draw, play, learn, record.
  async play(): Promise<RoundLog> {
    const { o, rng, league: live } = this;
    const t0 = performance.now();
    const start = this.start;
    const critic = this.ppo.critic.ready; // null with a critic runner still in training, and the worlds play meanwhile
    const policy: CrowdPolicy = { theta: Float32Array.from(this.ppo.theta), critic: critic && Float32Array.from(critic), logStd: Float64Array.from(this.ppo.logStd), criticHidden: o.hidden };
    // Draw every world of the round first (the rng order does not depend on the play).
    const jobs: CrowdJob[] = [];
    const meta: { regime: Regime; names: string[]; seconds: number }[] = [];
    for (let i = 0; i < o.worlds; i++) {
      const seed = 1 + ((deriveSeed(o.seed, this.worldCounter++) >>> 0) % (HELD_BASE - 1));
      if (seed >= HELD_BASE) throw new Error("world seeds ran into the held-out range");
      const regime = o.regimes[Math.min(o.regimes.length - 1, Math.floor(rng.next() * o.regimes.length))]!;
      const w = draw(regime, seed, this.start.plan.rayLength);
      const crowd = o.crowd > 0 ? o.crowd : w.crowd;
      const d = { ...w, crowd, seconds: o.seconds > 0 ? o.seconds : w.seconds, ...((o.huntPrey || o.huntDecoy) && regime === "hunt" ? { huntRange: { prey: o.huntPrey ?? [HUNT.preyEnergy, HUNT.preyEnergy], decoy: o.huntDecoy ?? [HUNT.decoyEnergy, HUNT.decoyEnergy] } } : {}) };
      const lw = drawWorld(live, () => rng.next());
      if (lw.kind !== "main") throw new Error("exploiter worlds are not trained yet");
      const { main, counts } = splitBodies(crowd - dummiesOf(d).length, lw.selfShare, lw.opponents); // hunt dummies are not league bodies
      const mainLearner = memberById(live, "main")!.learner!;
      const groups: GroupSpec[] = o.single
        ? [{ name: "main", count: 1, policy: 0, learner: mainLearner }, ...(main > 1 ? [{ name: "main", count: main - 1, policy: 0, learner: mainLearner }] : [])]
        : [{ name: "main", count: main, policy: 0, learner: mainLearner }];
      counts.forEach((n, i) => groups.push({ name: lw.opponents[i]!, count: n, policy: null, learner: memberById(live, lw.opponents[i]!)!.learner! }));
      placeGroups(d, groups.map((g) => g.count)); // fails early on a bad split
      const kill = o.killScope === "hunt" && regime !== "hunt" ? 0 : o.killReward;
      const endEnergy = o.endEnergy ?? SURVIVAL_REWARD.endEnergy;
      jobs.push({ world: buildWorld(d, groups), task: { noiseSeed: deriveSeed(o.seed, 0x7a51, seed), policies: [policy], repeat: 3, gamma: o.gamma, lambda: o.lambda, everyTick: o.everyTick, ...(o.endBootstrap === false ? { bootstrap: false } : {}), ...(o.foodReward || kill || o.energyShaping || o.energyReward || o.poisonCost !== SURVIVAL_REWARD.poisonCost || endEnergy !== SURVIVAL_REWARD.endEnergy ? { reward: { ...SURVIVAL_REWARD, endEnergy, poisonCost: o.poisonCost, food: o.foodReward, kill, energyPotential: (o.energyShaping * SURVIVAL_REWARD.perMinute) / (60 * STILL_UPKEEP), energyReward: (o.energyReward * SURVIVAL_REWARD.perMinute) / (60 * STILL_UPKEEP) } } : {}) } });
      meta.push({ regime, names: jobs[jobs.length - 1]!.world.groups.map((g) => g.name), seconds: d.seconds }); // the built world's groups, which end with the hunt dummies
    }
    const tp = performance.now();
    const results = await this.pool.play(jobs, this.ppo.critic.late);
    await this.ppo.critic.settle();
    const playSec = (performance.now() - tp) / 1000;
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
        if (name === DUMMY) continue; // hunt dummies: no league row, no stats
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
    const lrScale = o.lrDecay > 0 ? o.lrEnd + (1 - o.lrEnd) * Math.max(0, 1 - live.mainUpdates / o.lrDecay) : 1;
    if (o.lrDecay > 0) this.ppo.setLrScale(lrScale);
    const ends = rollouts.filter((b) => b.vEnd !== 0).map((b) => b.vEnd);
    let ys = 0, yy = 0, ee = 0, nm = 0; // the critic's error on a sample is its raw advantage (ret = adv + V)
    for (const b of rollouts) {
      const stride = b.obs.length / b.logp.length;
      for (let k = 0; k < b.logp.length; k++) if (b.obs[k * stride + stride - 1]! > 0.1) { ys += b.ret[k]!; yy += b.ret[k]! ** 2; ee += b.adv[k]! ** 2; nm++; }
    }
    const varMid = yy / nm - (ys / nm) ** 2;
    const evMid = nm > 0 && varMid > 1e-12 ? 1 - ee / nm / varMid : 0;
    const warm = this.ppo.iter < (o.criticWarmup ?? 0);
    const tl = performance.now();
    const step = this.ppo.learn(rollouts);
    const learnSec = (performance.now() - tl) / 1000;
    const dg = this.ppo.lastDiag!;
    let thrust = 0, brake = 0, decisions = 0, turnSat = 0, thrustSat = 0;
    const na = this.ppo.logStd.length; // z holds turn, thrust and (memoryActions) the memory targets per decision
    for (const b of rollouts) for (let k = 1; k < b.z.length; k += na) {
      const t = Math.tanh(b.z[k]!);
      if (Math.abs(b.z[k - 1]!) > 2) turnSat++;
      if (Math.abs(b.z[k]!) > 2) thrustSat++;
      thrust += t;
      if (t < -0.5) brake++;
      decisions++;
    }
    const ev = warm ? { snapshot: null } : recordUpdates(live, "main", 1, { plan: start.plan, genome: Float32Array.from(this.ppo.theta) });
    if (!warm && o.avgEvery > 0 && live.mainUpdates % o.avgEvery === 0) {
      this.avgRing.push(Float32Array.from(this.ppo.theta));
      if (this.avgRing.length > o.avgKeep) this.avgRing.shift();
    }
    const te = performance.now();
    const held = !warm && o.evalEvery > 0 && live.mainUpdates % o.evalEvery === 0 ? await this.check() : null;
    const evalSec = held ? (performance.now() - te) / 1000 : 0;
    this.round++;
    const minutes = sum(lives) / 60;
    return {
      round: this.round, updates: live.mainUpdates, worlds: o.worlds, samples: rollouts.reduce((s, b) => s + b.logp.length, 0), bodies: rollouts.length,
      mainLife: mean(lives), mainLifeShare: mean(shares), learnLife: mean(learnLives), food: mean(foods), poison: mean(poisons), foodPerMin: sum(foods) / minutes, thrust: thrust / decisions, brake: brake / decisions, turnSat: turnSat / decisions, thrustSat: thrustSat / decisions, killsPerMin: kills / minutes, poisonPerMin: sum(poisons) / minutes, regimes, opponents,
      train: step.train, kl: this.ppo.lastKl, lr: o.lr * lrScale, logStd: dg.logStd, explainedVar: dg.explainedVar, clipFrac: dg.clipFrac, gradNorm: dg.gradNorm, saturated: dg.saturated,
      bootMean: ends.length ? mean(ends) : 0, evMid, thetaNorm: Math.hypot(...dg.layerNorm), learnSec, playSec, evalSec, ...(warm ? { warmup: true } : {}), ...(held ?? {}), forgetting: forgettingIndex(live).index, cycling: cyclingIndex(live).index, snapshot: ev.snapshot, cpu: 0, wall: (performance.now() - t0) / 1000,
    };
  }
}
