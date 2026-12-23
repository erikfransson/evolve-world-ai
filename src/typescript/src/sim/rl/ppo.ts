import { genomeLength } from "../brain.ts";
import { createRng, deriveSeed } from "../rng.ts";
import type { StatefulRng } from "../rng.ts";
import type { PoolEntry } from "../seedPool.ts";
import { DEFAULT_POISON_COST } from "./envs.ts";
import type { EnvSpec, Learner, Library } from "./env.ts";
import { HELD_BASE } from "./trainer.ts";
import type { Scorer } from "./trainer.ts";
import { assertFinite } from "./resume.ts";
import { Adam, clipNorm, shuffle } from "./adam.ts";
import type { AdamState } from "./adam.ts";
import { Critic } from "./critic.ts";
import type { CriticState } from "./critic.ts";
import { MlpBatch, SparseRows } from "./mlpBatch.ts";
import { DiagRun, batchStats } from "./ppoDiag.ts";
import type { PpoDiag } from "./ppoDiag.ts";
import { LOG_2PI, playRollout, policyActions } from "./rollout.ts";
import type { Rollout, RolloutTask } from "./rollout.ts";

// Backprop RL: PPO (Schulman et al. 2017) on the creature's own brain. The policy samples the pre-tanh turn and thrust of the brain's
// output layer from a Gaussian with a learned, state-free log-std; the mean action (the brain as it is) is what plays held-out and in the
// Ecosystem. Memory units are observed; by default not trained (their targets come from the same weights, with no backprop through time).
// With memoryActions the memory targets are extra Gaussian actions (memory writes as actions, Peshkin et al. 1999), so the policy gradient trains them.
// A separate critic sees the brain input plus the time left, and GAE gives the advantages.

export interface PpoOptions {
  episodes: number; // per update
  epochs: number;
  minibatch: number; // samples
  lr: number; // policy Adam step
  criticLr: number;
  clip: number;
  gamma: number; // per tick
  lambda: number;
  logStd: number; // initial
  entropy: number; // bonus per unit of log-std
  criticHidden: number;
  repeat: number; // ticks one sampled action is held
  everyTick: boolean; // the brain acts every tick and only the sampled noise is held `repeat` ticks, as an offset (founders steer every tick)
  targetKl: number; // stop the update's epochs when a minibatch's approx KL passes 1.5 x this; 0 never stops
  poisonPenalty?: number; // training-only reward taken per poison item the learner eats, not in reported scores (1 by default; 0: poison costs only the energy and the future food)
  logStdMin?: number; // floor of the learned log-std (-1 by default: the policy keeps exploring); never below LOG_STD_RANGE[0]
  diag?: boolean; // fill Ppo.lastDiag after every update (no effect on the training)
  sampleCap?: number; // most samples one update trains on, drawn evenly at random (deterministic per iteration) from the batch; 0 or unset: all
  returnNorm?: boolean; // the critic learns running-normalised returns (PopArt: its outputs stay in return units, so rollouts are unchanged); off by default
  criticTime?: boolean; // false: a time-blind critic (the time-left input's weights are held at 0, so it sees a constant); on unless false
  anchor?: number; // decoupled decay of the policy weights toward the start genome, per Adam step theta -= lr x anchor x (theta - start); 0 or unset: none
  criticWarmup?: number; // the first K updates (Ppo.iter < K) train the critic only: policy and log-std stay put, their Adam starts at update K; 0 or unset: none
  memoryActions?: boolean; // the memory-target outputs are sampled actions too (own log-std each); the mean, i.e. the engine's forward, still deploys; off unless true
}

// gamma per tick for a horizon of about 3 300 ticks (110 s at 30 Hz), long enough to see starvation: PpoOptions.gamma = LONG_HORIZON_GAMMA.
export const LONG_HORIZON_GAMMA = 0.9997;

export const PPO_DEFAULTS: PpoOptions = { episodes: 16, epochs: 2, minibatch: 256, lr: 3e-3, criticLr: 3e-3, clip: 0.2, gamma: 0.995, lambda: 0.95, logStd: -0.5, entropy: 0, criticHidden: 32, repeat: 3, everyTick: false, targetKl: 0, logStdMin: -1, poisonPenalty: DEFAULT_POISON_COST };

export const LOG_STD_RANGE = [-3, 1] as const;

// One update's samples: a decision every `repeat` ticks.
interface Batch {
  obs: Float32Array; // n samples of `stride` values: the brain input, then the time left as a fraction
  stride: number;
  z: Float64Array; // sampled pre-tanh actions, A per sample (the policy's action count)
  logp: Float64Array;
  adv: Float64Array;
  ret: Float64Array;
  n: number;
}

export interface PpoStep {
  iter: number;
  train: number; // mean episode reward of the update's stochastic episodes
  best: number; // the best of those episodes
  std: number[]; // policy std per action
}

export interface PpoState extends CriticState {
  theta: number[];
  logStd: number[];
  policyAdam: AdamState;
  stdAdam: AdamState;
  rng: number;
  iter: number;
  episodesPlayed: number;
  envOffset: number;
}

export class Ppo {
  readonly theta: Float32Array; // the brain's genome
  readonly logStd: Float64Array;
  readonly options: PpoOptions; // repeat changes with setRepeat
  private readonly start: Float32Array; // the genome the run started from (options.anchor)
  lastKl = 0; // mean approx KL of the last minibatch the last update looked at
  lastDiag: PpoDiag | null = null; // set after every update when options.diag
  private diag: DiagRun | null = null; // of the running update
  lastEpochs = 0; // epochs the last update ran, fewer than options.epochs when targetKl stopped it
  private klSum = 0;
  iter = 0;
  episodesPlayed = 0;
  readonly critic: Critic;
  private readonly sizes: readonly number[]; // of the policy net
  private readonly A: number; // actions (policyActions)
  private readonly sd: Float64Array; // exp(logStd) of the current minibatch
  private readonly eps: Float64Array; // the sampled noise of lossAt's sample, in units of sd
  private readonly outSize: number; // outputs of the policy net
  private readonly policyAdam: Adam;
  private readonly stdAdam: Adam;
  private readonly rng: StatefulRng;
  private readonly seed: number;
  private envs: readonly EnvSpec[];
  private readonly learner: Learner;
  private readonly pool: readonly PoolEntry[] | null;
  private readonly library: Library;
  private envOffset = 0;

  // Episode k of an update plays envs[(envOffset + k) % envs.length]; the offset moves on by the update's episodes, so every env trains even when there are more envs than episodes.
  constructor(envs: readonly EnvSpec[], learner: Learner, sizes: readonly number[], options: Partial<PpoOptions>, seed: number, pool: readonly PoolEntry[] | null, library: Library | null) {
    this.envs = envs;
    this.learner = learner;
    this.pool = pool;
    this.library = library ?? {};
    this.options = { ...PPO_DEFAULTS, ...options };
    this.theta = Float32Array.from(learner.genome);
    this.start = Float32Array.from(learner.genome);
    if (this.theta.length !== genomeLength(sizes)) throw new Error("genome does not fit the brain sizes");
    this.A = policyActions(sizes, this.options.memoryActions);
    this.sd = new Float64Array(this.A);
    this.eps = new Float64Array(this.A);
    this.logStd = new Float64Array(this.A).fill(Math.max(this.options.logStdMin ?? LOG_STD_RANGE[0], this.options.logStd)); // a floor above the start raises it before the first update
    this.seed = seed;
    this.rng = createRng(deriveSeed(seed, 0x9905));
    this.critic = new Critic([sizes[0]! + 1, this.options.criticHidden, 1], { lr: this.options.criticLr, returnNorm: this.options.returnNorm === true, blind: this.options.criticTime === false }, this.rng);
    this.sizes = sizes.slice();
    this.outSize = sizes[sizes.length - 1]!;
    this.policyAdam = new Adam(this.theta.length, this.options.lr);
    this.stdAdam = new Adam(this.A, this.options.lr);
    if (this.options.sampleCap !== undefined && !(Number.isInteger(this.options.sampleCap) && this.options.sampleCap >= 0)) throw new Error("sampleCap must be a non-negative integer");
  }

  // Scales the policy and log-std Adam steps to options.lr x scale (an lr schedule; the critic keeps criticLr). Not saved: the caller sets it before each update.
  setLrScale(scale: number): void {
    if (!(Number.isFinite(scale) && scale > 0)) throw new Error("lr scale must be positive");
    this.policyAdam.lr = this.options.lr * scale;
    this.stdAdam.lr = this.options.lr * scale;
  }

  // Everything an update changes, so a run can stop and carry on later with identical results (opt-in, JSON safe).
  save(): PpoState {
    const { critic, criticAdam, returnNorm } = this.critic.save();
    return {
      theta: Array.from(this.theta), critic, logStd: Array.from(this.logStd),
      policyAdam: this.policyAdam.save(), stdAdam: this.stdAdam.save(), criticAdam,
      rng: this.rng.state, iter: this.iter, episodesPlayed: this.episodesPlayed, envOffset: this.envOffset,
      ...(returnNorm ? { returnNorm } : {}),
    };
  }

  load(s: PpoState): void {
    if (s.theta.length !== this.theta.length || s.logStd.length !== this.logStd.length) throw new Error("PPO state does not fit");
    assertFinite("PPO weight", s.theta);
    assertFinite("PPO log-std", s.logStd);
    assertFinite("PPO counter", [s.rng, s.iter, s.episodesPlayed, s.envOffset]);
    this.critic.load(s);
    this.theta.set(s.theta);
    this.logStd.set(s.logStd);
    this.policyAdam.load(s.policyAdam);
    this.stdAdam.load(s.stdAdam);
    this.rng.state = s.rng;
    this.iter = s.iter;
    this.episodesPlayed = s.episodesPlayed;
    this.envOffset = s.envOffset;
  }

  // Holds each sample for n ticks from the next update on (a schedule, e.g. 3 to explore from a fresh design, then 1).
  setRepeat(n: number): void {
    if (!Number.isInteger(n) || n < 1) throw new Error("repeat must be a positive integer");
    this.options.repeat = n;
  }

  // Trains on other envs from the next update on (of the same world); the weights carry on.
  setEnvs(envs: readonly EnvSpec[]): void {
    this.envs = envs;
  }

  // One update with the episodes played on this thread.
  step(): PpoStep {
    this.critic.assertSettled();
    return this.finish(this.tasks().map((task) => this.play(task)));
  }

  // One update with the episodes played by the scorer's helpers when it has any (the results do not depend on how many).
  async stepWith(player: Pick<Scorer, "rollouts">): Promise<PpoStep> {
    if (!player.rollouts) {
      await this.critic.settle();
      return this.step();
    }
    const rollouts = await player.rollouts(this.tasks(), this.critic.late);
    await this.critic.settle();
    return this.finish(rollouts);
  }

  private play(task: RolloutTask): Rollout {
    return playRollout(this.envs[task.env]!, this.learner.plan, task, this.pool, this.library);
  }

  private tasks(): RolloutTask[] {
    const o = this.options;
    const offset = this.envOffset % this.envs.length;
    this.envOffset = (offset + o.episodes) % this.envs.length;
    return Array.from({ length: o.episodes }, (_, e) => ({
      env: (offset + e) % this.envs.length,
      seed: this.rng.int(HELD_BASE),
      noiseSeed: this.rng.int(HELD_BASE),
      theta: this.theta,
      critic: this.critic.ready,
      logStd: this.logStd,
      repeat: o.repeat,
      everyTick: o.everyTick,
      poisonPenalty: o.poisonPenalty,
      gamma: o.gamma,
      lambda: o.lambda,
      criticHidden: o.criticHidden,
    }));
  }

  // One update on samples collected elsewhere (e.g. one Rollout per body of a crowd world, played with this policy's theta, critic and logStd).
  // Each Rollout holds n samples: obs (n x (brain input + time left)), z (n x actions, before the tanh; see policyActions), logp (behaviour log-prob), adv (GAE, raw) and ret (adv + value);
  // reward is the body's episode reward, only reported. The update normalises advantages over the whole batch (after sampleCap), as step() does.
  learn(samples: readonly Rollout[]): PpoStep {
    this.critic.assertSettled();
    if (samples.length === 0) throw new Error("learn needs at least one rollout");
    const stride = this.sizes[0]! + 1;
    let total = 0;
    for (const r of samples) {
      const n = r.logp.length;
      if (r.obs.length !== n * stride || r.z.length !== n * this.A || r.adv.length !== n || r.ret.length !== n) throw new Error("rollout arrays do not fit the policy");
      assertFinite("rollout", [r.reward]);
      assertFinite("rollout logp", r.logp);
      assertFinite("rollout adv", r.adv);
      assertFinite("rollout ret", r.ret);
      assertFinite("rollout z", r.z);
      assertFinite("rollout obs", r.obs);
      total += n;
    }
    if (total === 0) throw new Error("learn needs at least one sample");
    return this.finish(samples);
  }

  // Joins the episodes into one batch with normalised advantages, then updates.
  private finish(rollouts: readonly Rollout[]): PpoStep {
    let train = 0;
    let best = -Infinity;
    let n = 0;
    for (const r of rollouts) {
      train += r.reward / rollouts.length;
      best = Math.max(best, r.reward);
      n += r.logp.length;
    }
    const stride = this.sizes[0]! + 1;
    let batch: Batch = { obs: new Float32Array(n * stride), stride, z: new Float64Array(n * this.A), logp: new Float64Array(n), adv: new Float64Array(n), ret: new Float64Array(n), n };
    let at = 0;
    for (const r of rollouts) {
      batch.obs.set(r.obs, at * stride);
      batch.z.set(r.z, at * this.A);
      batch.logp.set(r.logp, at);
      batch.adv.set(r.adv, at);
      batch.ret.set(r.ret, at);
      at += r.logp.length;
    }
    this.episodesPlayed += rollouts.length;
    const cap = this.options.sampleCap ?? 0;
    if (cap > 0 && n > cap) batch = this.subsample(batch, cap);
    n = batch.n;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += batch.adv[i]!;
    mean /= n;
    let sq = 0;
    for (let i = 0; i < n; i++) sq += (batch.adv[i]! - mean) ** 2;
    const sd = Math.sqrt(sq / n) || 1;
    for (let i = 0; i < n; i++) batch.adv[i] = (batch.adv[i]! - mean) / sd;
    this.update(batch, { advMean: mean, advStd: sd, reward: train });
    this.iter++;
    return { iter: this.iter, train, best, std: Array.from(this.logStd, Math.exp) };
  }

  // `cap` samples of the batch in their original order: a partial Fisher-Yates draw from a generator seeded by the iteration, so the same batch gives the same subsample.
  private subsample(b: Batch, cap: number): Batch {
    const rng = createRng(deriveSeed(deriveSeed(this.seed, 0xca9), this.iter));
    const idx = Int32Array.from({ length: b.n }, (_, i) => i);
    for (let k = 0; k < cap; k++) {
      const j = k + rng.int(b.n - k);
      const t = idx[k]!;
      idx[k] = idx[j]!;
      idx[j] = t;
    }
    const keep = idx.subarray(0, cap).sort();
    const out: Batch = { obs: new Float32Array(cap * b.stride), stride: b.stride, z: new Float64Array(cap * this.A), logp: new Float64Array(cap), adv: new Float64Array(cap), ret: new Float64Array(cap), n: cap };
    for (let k = 0; k < cap; k++) {
      const i = keep[k]!;
      out.obs.set(b.obs.subarray(i * b.stride, (i + 1) * b.stride), k * b.stride);
      out.z.set(b.z.subarray(i * this.A, (i + 1) * this.A), k * this.A);
      out.logp[k] = b.logp[i]!;
      out.adv[k] = b.adv[i]!;
      out.ret[k] = b.ret[i]!;
    }
    return out;
  }

  // Policy loss of sample i, whose outputs start at u[uOff]: writes d(loss)/d(outputs) at dOut[dOff] and adds the log-std gradient. this.sd holds exp(logStd).
  private lossAt(b: Batch, i: number, u: Float64Array, uOff: number, dOut: Float64Array, dOff: number, gStd: Float64Array): void {
    const { options: o, A: na, sd, logStd, eps, outSize } = this;
    const { z, logp } = b;
    let lp = 0;
    for (let a = 0; a < na; a++) {
      const e = (eps[a] = (z[i * na + a]! - u[uOff + a]!) / sd[a]!);
      lp += -0.5 * e * e - logStd[a]! - 0.5 * LOG_2PI;
    }
    const d = lp - logp[i]!;
    const ratio = Math.exp(d);
    this.klSum += ratio - 1 - d; // k3 estimator of KL(old, new)
    const A = b.adv[i]!;
    const clipped = (A > 0 && ratio > 1 + o.clip) || (A < 0 && ratio < 1 - o.clip);
    this.diag?.sample(clipped);
    const dLp = clipped ? 0 : -ratio * A; // d(loss)/d(log prob), loss = -min(r A, clip(r) A)
    for (let a = 0; a < na; a++) {
      const e = eps[a]!;
      dOut[dOff + a] = (dLp * e) / sd[a]!;
      gStd[a] = gStd[a]! + (dLp * (e * e - 1) - o.entropy);
    }
    for (let a = na; a < outSize; a++) dOut[dOff + a] = 0;
  }

  // The minibatch order[start ... end) through the policy as matrices; adds the gradients in sample order.
  private policyGradients(pol: MlpBatch, b: Batch, sp: SparseRows, order: Int32Array, start: number, end: number, gPol: Float64Array, gStd: Float64Array): void {
    const m = end - start;
    for (let a = 0; a < this.A; a++) this.sd[a] = Math.exp(this.logStd[a]!);
    pol.forward(this.theta, b.obs, b.stride, sp, order, start, m);
    const u = pol.out;
    const dOut = pol.outDelta;
    for (let s = 0; s < m; s++) this.lossAt(b, order[start + s]!, u, s * this.outSize, dOut, s * this.outSize, gStd);
    pol.backward(this.theta, b.obs, b.stride, sp, gPol);
  }

  // The policy and the critic share only the samples, their order and, when the KL stops the policy early, the number of minibatches. So the two
  // halves train one after the other here, or the critic's on the runner while this thread does the policy's.
  private update(b: Batch, about: Pick<PpoDiag, "advMean" | "advStd" | "reward">): void {
    const o = this.options;
    this.diag = o.diag ? new DiagRun({ ...about, ...batchStats({ sizes: this.sizes, weights: this.theta }, { sizes: this.critic.sizes, weights: this.critic.raw }, b) }) : null;
    const endCritic = this.critic.begin(b, { epochs: o.epochs, minibatch: o.minibatch, order: this.rng.state, mayStop: o.targetKl > 0 });
    const sparse = new SparseRows(b.obs, b.n, b.stride); // the nonzero inputs, found once for the epochs of both halves
    const steps = this.trainPolicy(b, sparse);
    const diag = (this.lastDiag = this.diag?.finish(this.theta, this.sizes, this.logStd, this.lastEpochs) ?? null);
    endCritic(steps, sparse, (gradNorm) => {
      if (diag) diag.criticGradNorm = gradNorm;
    });
  }

  // The policy's and the log-std's epochs; returns the minibatches done before the KL stop.
  private trainPolicy(b: Batch, sparse: SparseRows): number {
    const o = this.options;
    const gPol = new Float64Array(this.theta.length);
    const gStd = new Float64Array(this.A);
    const order = Int32Array.from({ length: b.n }, (_, i) => i);
    const warm = this.iter < (o.criticWarmup ?? 0); // critic-only update: the policy keeps playing but does not move
    const net = new MlpBatch(this.sizes, this.A, Math.min(b.n, o.minibatch));
    const rec = { norm: 0 };
    let steps = 0;
    this.lastEpochs = 0;
    for (let epoch = 0; epoch < o.epochs; epoch++) {
      shuffle(order, this.rng);
      this.lastEpochs++;
      for (let start = 0; start < b.n; start += o.minibatch) {
        const end = Math.min(b.n, start + o.minibatch);
        this.klSum = 0;
        gPol.fill(0);
        gStd.fill(0);
        this.policyGradients(net, b, sparse, order, start, end, gPol, gStd);
        const m = end - start;
        this.lastKl = this.klSum / m;
        this.diag?.minibatch(this.lastKl);
        // The policy moved too far from the one that played: no step from this minibatch and no more epochs.
        if (o.targetKl > 0 && this.lastKl > 1.5 * o.targetKl) return steps;
        steps++;
        // A non-finite gradient (a numeric blow-up) would poison the weights for good through Adam, so that minibatch is skipped (each half skips its own).
        if (!clipNorm(gPol, m, rec)) continue;
        this.diag?.step(rec.norm);
        if (!clipNorm(gStd, m) || warm) continue;
        this.policyAdam.step(this.theta, gPol);
        if (o.anchor) {
          const k = this.policyAdam.lr * o.anchor;
          for (let i = 0; i < this.theta.length; i++) this.theta[i]! -= k * (this.theta[i]! - this.start[i]!);
        }
        this.stdAdam.step(this.logStd, gStd);
        for (let a = 0; a < this.A; a++) this.logStd[a] = Math.min(LOG_STD_RANGE[1], Math.max(o.logStdMin ?? LOG_STD_RANGE[0], this.logStd[a]!));
      }
    }
    return steps;
  }
}
