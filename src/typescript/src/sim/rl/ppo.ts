import { fastTanh, genomeLength, layerSizes, randomGenome } from "../brain.ts";
import { DEFAULT_CONFIG } from "../config.ts";
import type { Creature } from "../creature.ts";
import { createRng, deriveSeed } from "../rng.ts";
import type { StatefulRng } from "../rng.ts";
import type { PoolEntry } from "../seedPool.ts";
import { OUTPUT_SIZE } from "../sensors.ts";
import type { Rng } from "../types.ts";
import { DEFAULT_POISON_COST } from "./envs.ts";
import { earlyWeight, layoutConfig, runEpisode } from "./env.ts";
import type { EnvSpec, Learner, Library } from "./env.ts";
import { HELD_BASE, scoreGenomes } from "./trainer.ts";
import type { RlTrainer, Score, Scorer, StepResult } from "./trainer.ts";
import { assertFinite } from "./resume.ts";
import type { CriticOffload } from "./criticOffload.ts";
import { MlpBatch, SparseRows } from "./mlpBatch.ts";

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
  batchedUpdate?: boolean; // the update runs a minibatch through the nets as matrices (mlpBatch.ts, bit-identical to the one-sample loops); on unless false
  returnNorm?: boolean; // the critic learns running-normalised returns (PopArt: its outputs stay in return units, so rollouts are unchanged); off by default
  criticTime?: boolean; // false: a time-blind critic (the time-left input's weights are held at 0, so it sees a constant); on unless false
  anchor?: number; // decoupled decay of the policy weights toward the start genome, per Adam step theta -= lr x anchor x (theta - start); 0 or unset: none
  criticWarmup?: number; // the first K updates (Ppo.iter < K) train the critic only: policy and log-std stay put, their Adam starts at update K; 0 or unset: none
  memoryActions?: boolean; // the memory-target outputs are sampled actions too (own log-std each); the mean, i.e. the engine's forward, still deploys; off unless true
}

// gamma per tick for a horizon of about 3 300 ticks (110 s at 30 Hz), long enough to see starvation: PpoOptions.gamma = LONG_HORIZON_GAMMA.
export const LONG_HORIZON_GAMMA = 0.9997;
const RETURN_SD_FLOOR = 1e-3; // a near-constant batch must not blow the normalised targets up
const sdOf = (variance: number): number => Math.max(Math.sqrt(variance), RETURN_SD_FLOOR);
const RETURN_NORM_COUNT_CAP = 1e5; // samples the running return statistics average over, so they follow a drifting scale


// What one update looked like, for finding out why learning stalls (PpoOptions.diag).
export interface PpoDiag {
  layerNorm: number[]; // L2 norm of each policy layer's weights and biases
  layerMax: number[]; // max |w| of each layer
  saturated: number[]; // per hidden layer, share of units with |pre-activation| > 2.5 on the batch (sampled)
  gradNorm: number; // mean pre-clip policy gradient norm over the update's minibatches (per-sample mean)
  criticGradNorm: number;
  clipActive: number; // share of minibatches whose policy gradient was cut to MAX_GRAD_NORM
  logStd: number[];
  kl: number; // mean approx KL over the minibatches
  klMax: number;
  clipFrac: number; // share of samples outside the PPO clip range
  explainedVar: number; // critic against the returns, before the update
  advMean: number; // raw GAE advantage before normalisation
  advStd: number;
  reward: number; // mean episode reward of the update
  samples: number;
  epochs: number;
}

export const PPO_DEFAULTS: PpoOptions = { episodes: 16, epochs: 2, minibatch: 256, lr: 3e-3, criticLr: 3e-3, clip: 0.2, gamma: 0.995, lambda: 0.95, logStd: -0.5, entropy: 0, criticHidden: 32, repeat: 3, everyTick: false, targetKl: 0, logStdMin: -1, poisonPenalty: DEFAULT_POISON_COST };

// Actions of the policy: turn and thrust, plus every memory target with memoryActions. A rollout reads the count from its logStd's length.
export function policyActions(sizes: readonly number[], memoryActions: boolean | undefined): number {
  return memoryActions === true ? sizes[sizes.length - 1]! : OUTPUT_SIZE;
}
export function checkActions(sizes: readonly number[], actions: number): number {
  if (actions !== OUTPUT_SIZE && actions !== sizes[sizes.length - 1]!) throw new Error("the policy's log-std fits neither turn and thrust nor all outputs");
  return actions;
}
const LOG_2PI = Math.log(2 * Math.PI);
export const LOG_STD_RANGE = [-3, 1] as const;
const MAX_GRAD_NORM = 0.5;
const SAT_ACT = Math.tanh(2.5); // a tanh unit with |pre-activation| above 2.5 outputs more than this
const DIAG_SAMPLES = 1024; // samples the batch statistics look at
const DT = DEFAULT_CONFIG.dt; // the env worlds keep the default tick

// An MLP in the brain's genome layout (per layer weights [out][in], then biases), tanh on hidden layers, linear outputs.
// acts[l] holds layer l's values from the last forward (acts[0] the input, the last the pre-activation outputs).
export class Mlp {
  readonly sizes: readonly number[];
  readonly acts: Float64Array[];
  private readonly deltas: Float64Array[];
  private readonly active: Int32Array; // nonzero inputs of the last forward (mostly one-hot ray flags), the first layer skips the rest
  private nActive = 0;
  private readonly used: number; // outputs computed; the policy needs only turn and thrust, not the memory targets

  constructor(sizes: readonly number[], used = sizes[sizes.length - 1]!) {
    this.sizes = sizes.slice();
    this.used = used;
    this.acts = sizes.map((n) => new Float64Array(n));
    this.deltas = sizes.map((n) => new Float64Array(n));
    this.active = new Int32Array(sizes[0]!);
  }

  // The input is read from input[offset ...], so samples can sit side by side in one array.
  forward(params: Float32Array | Float64Array, input: Float32Array | Float64Array, offset = 0): Float64Array {
    this.load(input, offset);
    let at = 0;
    for (let l = 0; l + 1 < this.sizes.length; l++) at = this.layer(l, at, params);
    return this.acts[this.sizes.length - 1]!;
  }

  // Forward of two samples through the same params: the dense layers read each weight once for both. Each Mlp ends as after its own forward.
  static forward2(a: Mlp, b: Mlp, params: Float32Array | Float64Array, input: Float32Array | Float64Array, offA: number, offB: number): void {
    a.load(input, offA);
    b.load(input, offB);
    const sizes = a.sizes;
    let at = a.layer(0, 0, params);
    b.layer(0, 0, params);
    for (let l = 1; l + 1 < sizes.length; l++) {
      const nIn = sizes[l]!;
      const nOut = sizes[l + 1]!;
      const sa = a.acts[l]!;
      const sb = b.acts[l]!;
      const da = a.acts[l + 1]!;
      const db = b.acts[l + 1]!;
      const bias = at + nIn * nOut;
      const hidden = l + 2 < sizes.length;
      const count = hidden ? nOut : a.used;
      let j = 0;
      for (; j + 2 <= count; j += 2) {
        let a0 = params[bias + j]!;
        let a1 = params[bias + j + 1]!;
        let b0 = a0;
        let b1 = a1;
        const r0 = at + j * nIn;
        const r1 = r0 + nIn;
        for (let i = 0; i < nIn; i++) {
          const p0 = params[r0 + i]!;
          const p1 = params[r1 + i]!;
          const x = sa[i]!;
          const y = sb[i]!;
          a0 += p0 * x;
          a1 += p1 * x;
          b0 += p0 * y;
          b1 += p1 * y;
        }
        if (hidden) {
          da[j] = fastTanh(a0);
          da[j + 1] = fastTanh(a1);
          db[j] = fastTanh(b0);
          db[j + 1] = fastTanh(b1);
        } else {
          da[j] = a0;
          da[j + 1] = a1;
          db[j] = b0;
          db[j + 1] = b1;
        }
      }
      for (; j < count; j++) {
        let x = params[bias + j]!;
        let y = x;
        const row = at + j * nIn;
        for (let i = 0; i < nIn; i++) {
          const p = params[row + i]!;
          x += p * sa[i]!;
          y += p * sb[i]!;
        }
        da[j] = hidden ? fastTanh(x) : x;
        db[j] = hidden ? fastTanh(y) : y;
      }
      at = bias + nOut;
    }
  }

  private load(input: Float32Array | Float64Array, offset: number): void {
    const { sizes, acts, active } = this;
    let n = 0;
    for (let i = 0; i < sizes[0]!; i++) {
      const v = input[offset + i]!;
      acts[0]![i] = v;
      if (v !== 0) active[n++] = i;
    }
    this.nActive = n;
  }

  // Layer l of the forward, the weights starting at `at`; returns where the next layer's start.
  private layer(l: number, at: number, params: Float32Array | Float64Array): number {
    const { sizes, acts, active } = this;
    const n = this.nActive;
    const nIn = sizes[l]!;
    const nOut = sizes[l + 1]!;
    const src = acts[l]!;
    const dst = acts[l + 1]!;
    const bias = at + nIn * nOut;
    const hidden = l + 2 < sizes.length;
    const count = hidden ? nOut : this.used;
    // Four outputs at a time keep the running sums in registers; each sum still adds in input order, so results are unchanged.
    let j = 0;
    for (; j + 4 <= count; j += 4) {
      let s0 = params[bias + j]!;
      let s1 = params[bias + j + 1]!;
      let s2 = params[bias + j + 2]!;
      let s3 = params[bias + j + 3]!;
      const r0 = at + j * nIn;
      const r1 = r0 + nIn;
      const r2 = r1 + nIn;
      const r3 = r2 + nIn;
      if (l === 0) {
        for (let k = 0; k < n; k++) {
          const i = active[k]!;
          const v = src[i]!;
          s0 += params[r0 + i]! * v;
          s1 += params[r1 + i]! * v;
          s2 += params[r2 + i]! * v;
          s3 += params[r3 + i]! * v;
        }
      } else {
        for (let i = 0; i < nIn; i++) {
          const v = src[i]!;
          s0 += params[r0 + i]! * v;
          s1 += params[r1 + i]! * v;
          s2 += params[r2 + i]! * v;
          s3 += params[r3 + i]! * v;
        }
      }
      if (hidden) {
        dst[j] = fastTanh(s0);
        dst[j + 1] = fastTanh(s1);
        dst[j + 2] = fastTanh(s2);
        dst[j + 3] = fastTanh(s3);
      } else {
        dst[j] = s0;
        dst[j + 1] = s1;
        dst[j + 2] = s2;
        dst[j + 3] = s3;
      }
    }
    for (; j < count; j++) {
      let s = params[bias + j]!;
      const row = at + j * nIn;
      if (l === 0) for (let k = 0; k < n; k++) s += params[row + active[k]!]! * src[active[k]!]!;
      else for (let i = 0; i < nIn; i++) s += params[row + i]! * src[i]!;
      dst[j] = hidden ? fastTanh(s) : s;
    }
    return bias + nOut;
  }

  // Adds d(loss)/d(params) to grad, given d(loss)/d(outputs) of the last forward.
  backward(params: Float32Array | Float64Array, dOut: Float64Array, grad: Float64Array): void {
    const { sizes, deltas } = this;
    const L = sizes.length - 1;
    for (let j = 0; j < sizes[L]!; j++) deltas[L]![j] = dOut[j]!;
    let end = grad.length;
    for (let l = L - 1; l >= 0; l--) {
      const bias = end - sizes[l + 1]!;
      end = bias - sizes[l]! * sizes[l + 1]!;
      this.backLayer(l, end, bias, params, grad);
    }
  }

  // Backward of two samples (a's gradient first, then b's, so every grad entry adds in the order of two separate backwards).
  static backward2(a: Mlp, b: Mlp, params: Float32Array | Float64Array, dOutA: Float64Array, dOutB: Float64Array, grad: Float64Array): void {
    const sizes = a.sizes;
    const L = sizes.length - 1;
    for (let j = 0; j < sizes[L]!; j++) {
      a.deltas[L]![j] = dOutA[j]!;
      b.deltas[L]![j] = dOutB[j]!;
    }
    let end = grad.length;
    for (let l = L - 1; l >= 0; l--) {
      const nIn = sizes[l]!;
      const nOut = sizes[l + 1]!;
      const bias = end - nOut;
      const at = bias - nIn * nOut;
      end = at;
      if (l === 0) {
        a.backLayer(0, at, bias, params, grad);
        b.backLayer(0, at, bias, params, grad);
        continue;
      }
      const da = a.deltas[l + 1]!;
      const db = b.deltas[l + 1]!;
      const sa = a.acts[l]!;
      const sb = b.acts[l]!;
      const ba = a.deltas[l]!;
      const bb = b.deltas[l]!;
      ba.fill(0);
      bb.fill(0);
      // Two rows of weights at a time. A zero delta adds +-0, which changes no sum that starts at +0, so no row is skipped.
      let j = 0;
      for (; j + 4 <= nOut; j += 4) {
        const a0 = da[j]!;
        const a1 = da[j + 1]!;
        const a2 = da[j + 2]!;
        const a3 = da[j + 3]!;
        const b0 = db[j]!;
        const b1 = db[j + 1]!;
        const b2 = db[j + 2]!;
        const b3 = db[j + 3]!;
        grad[bias + j] += a0;
        grad[bias + j] += b0;
        grad[bias + j + 1] += a1;
        grad[bias + j + 1] += b1;
        grad[bias + j + 2] += a2;
        grad[bias + j + 2] += b2;
        grad[bias + j + 3] += a3;
        grad[bias + j + 3] += b3;
        const r0 = at + j * nIn;
        const r1 = r0 + nIn;
        const r2 = r1 + nIn;
        const r3 = r2 + nIn;
        for (let i = 0; i < nIn; i++) {
          const x = sa[i]!;
          const y = sb[i]!;
          const p0 = params[r0 + i]!;
          const p1 = params[r1 + i]!;
          const p2 = params[r2 + i]!;
          const p3 = params[r3 + i]!;
          grad[r0 + i] = grad[r0 + i]! + a0 * x + b0 * y;
          grad[r1 + i] = grad[r1 + i]! + a1 * x + b1 * y;
          grad[r2 + i] = grad[r2 + i]! + a2 * x + b2 * y;
          grad[r3 + i] = grad[r3 + i]! + a3 * x + b3 * y;
          ba[i] = ba[i]! + a0 * p0 + a1 * p1 + a2 * p2 + a3 * p3;
          bb[i] = bb[i]! + b0 * p0 + b1 * p1 + b2 * p2 + b3 * p3;
        }
      }
      for (; j + 2 <= nOut; j += 2) {
        const a0 = da[j]!;
        const a1 = da[j + 1]!;
        const b0 = db[j]!;
        const b1 = db[j + 1]!;
        grad[bias + j] += a0;
        grad[bias + j] += b0;
        grad[bias + j + 1] += a1;
        grad[bias + j + 1] += b1;
        const r0 = at + j * nIn;
        const r1 = r0 + nIn;
        for (let i = 0; i < nIn; i++) {
          const x = sa[i]!;
          const y = sb[i]!;
          const p0 = params[r0 + i]!;
          const p1 = params[r1 + i]!;
          grad[r0 + i] = grad[r0 + i]! + a0 * x + b0 * y;
          grad[r1 + i] = grad[r1 + i]! + a1 * x + b1 * y;
          ba[i] = ba[i]! + a0 * p0 + a1 * p1;
          bb[i] = bb[i]! + b0 * p0 + b1 * p1;
        }
      }
      for (; j < nOut; j++) {
        const a0 = da[j]!;
        const b0 = db[j]!;
        grad[bias + j] += a0;
        grad[bias + j] += b0;
        const r0 = at + j * nIn;
        for (let i = 0; i < nIn; i++) {
          const p0 = params[r0 + i]!;
          grad[r0 + i] = grad[r0 + i]! + a0 * sa[i]! + b0 * sb[i]!;
          ba[i] = ba[i]! + a0 * p0;
          bb[i] = bb[i]! + b0 * p0;
        }
      }
      for (let i = 0; i < nIn; i++) {
        ba[i] *= 1 - sa[i]! * sa[i]!; // tanh'
        bb[i] *= 1 - sb[i]! * sb[i]!;
      }
    }
  }

  // Layer l of the backward: its weights start at `at`, its biases at `bias`; fills deltas[l] for the layer below.
  private backLayer(l: number, at: number, bias: number, params: Float32Array | Float64Array, grad: Float64Array): void {
    const { sizes, acts, deltas, active } = this;
    const nIn = sizes[l]!;
    const nOut = sizes[l + 1]!;
    const d = deltas[l + 1]!;
    const src = acts[l]!;
    const back = deltas[l]!;
    if (l > 0) back.fill(0);
    for (let j = 0; j < nOut; j++) {
      const dj = d[j]!;
      if (dj === 0) continue;
      grad[bias + j] += dj;
      const row = at + j * nIn;
      if (l === 0) {
        for (let k = 0; k < this.nActive; k++) grad[row + active[k]!] += dj * src[active[k]!]!;
        continue;
      }
      // Two rows at a time halve the passes over back; each back[i] still adds in row order.
      const dn = j + 1 < nOut ? d[j + 1]! : 0;
      if (dn !== 0) {
        grad[bias + j + 1] += dn;
        const row2 = row + nIn;
        for (let i = 0; i < nIn; i++) {
          const v = src[i]!;
          grad[row + i] += dj * v;
          grad[row2 + i] += dn * v;
          back[i] = back[i]! + dj * params[row + i]! + dn * params[row2 + i]!;
        }
        j++;
        continue;
      }
      for (let i = 0; i < nIn; i++) {
        grad[row + i] += dj * src[i]!;
        back[i] += dj * params[row + i]!;
      }
    }
    if (l > 0) for (let i = 0; i < nIn; i++) back[i] *= 1 - src[i]! * src[i]!; // tanh'
  }
}

export interface AdamState {
  m: number[];
  v: number[];
  t: number;
}

export class Adam {
  private readonly m: Float64Array;
  private readonly v: Float64Array;
  private t = 0;
  lr: number; // Ppo.setLrScale changes it during a run

  constructor(n: number, lr: number) {
    this.lr = lr;
    this.m = new Float64Array(n);
    this.v = new Float64Array(n);
  }

  // Moments and step count, for resuming a run (JSON safe: the numbers round-trip exactly).
  save(): AdamState {
    return { m: Array.from(this.m), v: Array.from(this.v), t: this.t };
  }

  load(s: AdamState): void {
    if (s.m.length !== this.m.length || s.v.length !== this.v.length) throw new Error("Adam state does not fit");
    assertFinite("Adam moment", s.m);
    assertFinite("Adam moment", s.v);
    assertFinite("Adam step", s.t);
    this.m.set(s.m);
    this.v.set(s.v);
    this.t = s.t;
  }

  // Descends along grad.
  step(params: Float32Array | Float64Array, grad: Float64Array): void {
    this.t++;
    const b1 = 1 - 0.9 ** this.t;
    const b2 = 1 - 0.999 ** this.t;
    for (let i = 0; i < params.length; i++) {
      this.m[i] = 0.9 * this.m[i]! + 0.1 * grad[i]!;
      this.v[i] = 0.999 * this.v[i]! + 0.001 * grad[i]! * grad[i]!;
      params[i] -= (this.lr * this.m[i]! / b1) / (Math.sqrt(this.v[i]! / b2) + 1e-8);
    }
  }
}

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

// One stochastic episode to play: everything it needs is in the task, so it runs on any thread and gives the same samples.
export interface RolloutTask {
  env: number; // index into the run's envs
  seed: number; // the episode's world
  noiseSeed: number; // the policy's exploration noise
  theta: Float32Array;
  critic: Float32Array;
  logStd: Float64Array;
  repeat: number;
  everyTick?: boolean; // as PpoOptions.everyTick
  poisonPenalty?: number; // as PpoOptions.poisonPenalty
  gamma: number;
  lambda: number;
  criticHidden: number;
}

// The episode's samples (n = logp.length) with GAE advantages, not yet normalised, and the episode reward.
export interface Rollout {
  obs: Float32Array;
  z: Float64Array;
  logp: Float64Array;
  adv: Float64Array;
  ret: Float64Array;
  reward: number;
}

// GAE over the first n steps of one body's trajectory. g is the discount per decision step (gamma ** repeat).
// lastValue is the value after the last step: 0 when the body died (terminal), the critic's value of the state after it when the episode was only cut off
// (a survivor at the time cap), so a survivor is not scored as if it had died.
export function computeGae(rewards: ArrayLike<number>, values: ArrayLike<number>, n: number, g: number, lambda: number, lastValue: number): { adv: Float64Array; ret: Float64Array } {
  const adv = new Float64Array(n);
  const ret = new Float64Array(n);
  let next = lastValue;
  let gae = 0;
  for (let k = n - 1; k >= 0; k--) {
    gae = rewards[k]! + g * next - values[k]! + g * lambda * gae;
    next = values[k]!;
    adv[k] = gae;
    ret[k] = gae + values[k]!;
  }
  return { adv, ret };
}

// Plays one episode with the stochastic policy and turns it into samples with GAE advantages.
export function playRollout(env: EnvSpec, plan: Learner["plan"], task: RolloutTask, pool: readonly PoolEntry[] | null, library: Library): Rollout {
  const { theta, critic, logStd, repeat } = task;
  const sizes = layerSizes(layoutConfig(env.world), plan);
  const d = sizes[0]!;
  const stride = d + 1;
  const A = checkActions(sizes, logStd.length);
  const policyNet = new Mlp(sizes, A);
  const criticNet = new Mlp([stride, task.criticHidden, 1]);
  const rng = createRng(task.noiseSeed);
  const ticks = Math.round(env.seconds / DT);
  const cap = Math.ceil(ticks / repeat);
  const obs = new Float32Array(cap * stride);
  const z = new Float64Array(cap * A);
  const logp = new Float64Array(cap);
  const rewards = new Float64Array(cap);
  const held = new Float64Array(A); // the held action, or with everyTick the held noise
  const std = Float64Array.from(logStd, Math.exp);
  let n = 0;
  let t = 0;
  let eaten = 0;
  let kills = 0;
  let bites = 0; // poison bites already charged
  const penalty = env.reward.poison === undefined ? task.poisonPenalty ?? 0 : 0; // an env with its own poison cost is not charged twice
  const cost = penalty + (env.reward.poison ?? 0); // the env's own poison cost is in the episode reward, so each bite carries it on its step too
  // Stores the sample for this tick's input and means, and leaves each action's noise (std * eps) in held.
  const sampleAt = (input: Float32Array, u: Float64Array): void => {
    const at = n * stride;
    obs.set(input, at);
    obs[at + d] = 1 - t / ticks;
    let lp = 0;
    for (let a = 0; a < A; a++) {
      const eps = rng.normal();
      held[a] = std[a]! * eps;
      lp += -0.5 * eps * eps - logStd[a]! - 0.5 * LOG_2PI;
      z[n * A + a] = u[a]! + std[a]! * eps;
    }
    logp[n++] = lp;
  };
  // The brain runs on sample ticks only and its sampled action is held.
  const holdAction = (c: Creature): void => {
    if (t % repeat === 0) {
      const input = c.brain.layerActivations()[0]!;
      const u = policyNet.forward(theta, input);
      sampleAt(input, u);
      for (let a = 0; a < A; a++) held[a] = u[a]! + held[a]!;
    }
    for (let a = 0; a < A; a++) c.outputs[a] = Math.tanh(held[a]!);
    t++;
  };
  // The brain runs every tick and only the noise is held; the logp covers the sample's own tick only (an approximation).
  const holdNoise = (c: Creature): void => {
    const input = c.brain.layerActivations()[0]!;
    const u = policyNet.forward(theta, input);
    if (t % repeat === 0) sampleAt(input, u);
    for (let a = 0; a < A; a++) c.outputs[a] = Math.tanh(u[a]! + held[a]!);
    t++;
  };
  const act = task.everyTick === true ? holdNoise : holdAction;
  const w = env.reward;
  const result = runEpisode(env, { plan, genome: theta }, task.seed, pool, library, (eco) => {
    const me = eco.get(0);
    if (!me) return;
    rewards[n - 1]! += ((w.food ?? 0) + (w.early ?? 0) * earlyWeight(t, ticks)) * (me.eaten - eaten) + (w.kill ?? 0) * (me.kills - kills) + (w.survive ?? 0) * DT;
    if (cost !== 0 && me.poisonBites > bites) {
      rewards[n - 1]! -= cost * (me.poisonBites - bites);
      bites = me.poisonBites;
    }
    eaten = me.eaten;
    kills = me.kills;
  }, act);
  // The rest of the reward (food on the dying tick, end energy, time left, rams) comes at the end, so the steps sum to the episode's.
  let sum = 0;
  for (let k = 0; k < n; k++) sum += rewards[k]!;
  // The steps already hold the penalty of the bites the hook saw; the rest (a lethal bite, after which the learner is gone) is charged here.
  rewards[n - 1]! += result.reward - penalty * result.poison - sum;
  // GAE, the episode ending at its last sample (time is in the critic's input, so the horizon is part of the state).
  const values = new Float64Array(n);
  for (let k = 0; k < n; k++) values[k] = criticNet.forward(critic, obs, k * stride)[0]!;
  const { adv, ret } = computeGae(rewards, values, n, task.gamma ** repeat, task.lambda, 0);
  // Exact-size copies, so a helper hands over buffers with no slack.
  return { obs: obs.slice(0, n * stride), z: z.slice(0, n * A), logp: logp.slice(0, n), adv, ret, reward: result.reward };
}

export interface PpoStep {
  iter: number;
  train: number; // mean episode reward of the update's stochastic episodes
  best: number; // the best of those episodes
  std: number[]; // policy std per action
}

export interface PpoState {
  theta: number[];
  critic: number[];
  logStd: number[];
  policyAdam: AdamState;
  stdAdam: AdamState;
  criticAdam: AdamState;
  rng: number;
  iter: number;
  episodesPlayed: number;
  envOffset: number;
  returnNorm?: { mean: number; variance: number; count: number; critic: number[] }; // only with options.returnNorm; critic is the trained normalised copy
}

export class Ppo {
  readonly theta: Float32Array; // the brain's genome
  readonly logStd: Float64Array;
  readonly options: PpoOptions; // repeat changes with setRepeat
  private readonly start: Float32Array; // the genome the run started from (options.anchor)
  lastKl = 0; // mean approx KL of the last minibatch the last update looked at
  lastDiag: PpoDiag | null = null; // set after every update when options.diag
  private dgrad = { n: 0, critN: 0, klN: 0, pol: 0, crit: 0, clipped: 0, kl: 0, klMax: 0, clipSamples: 0, samples: 0, advMean: 0, advStd: 0, reward: 0 };
  lastEpochs = 0; // epochs the last update ran, fewer than options.epochs when targetKl stopped it
  private klSum = 0;
  iter = 0;
  episodesPlayed = 0;
  private readonly critic: Float32Array; // Float32 like the genome, so the Mlp loops see one array type
  private readonly criticN: Float32Array | null; // with returnNorm: the trained copy, whose output is the normalised return; `critic` is derived from it
  private rn = { mean: 0, variance: 1, count: 0 }; // running return statistics (returnNorm)
  private readonly policyNet: Mlp;
  private readonly criticNet: Mlp;
  private readonly policyNet2: Mlp; // second nets for the pairs of samples
  private readonly criticNet2: Mlp;
  private batchPol: MlpBatch | null = null; // the batched update's nets (options.batchedUpdate)
  private batchCrit: MlpBatch | null = null;
  private readonly A: number; // actions (policyActions)
  private readonly sd: Float64Array; // exp(logStd) of the current minibatch
  private readonly outSize: number; // outputs of the policy net
  private readonly policyAdam: Adam;
  private readonly stdAdam: Adam;
  private readonly criticAdam: Adam;
  private readonly rng: StatefulRng;
  private readonly seed: number;
  private envs: readonly EnvSpec[];
  private readonly learner: Learner;
  private readonly pool: readonly PoolEntry[] | null;
  private readonly library: Library;
  private envOffset = 0;
  private offload: CriticOffload | null = null; // runs the critic half of the batched update on a helper thread (bit-identical)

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
    this.logStd = new Float64Array(this.A).fill(Math.max(this.options.logStdMin ?? LOG_STD_RANGE[0], this.options.logStd)); // a floor above the start raises it before the first update
    this.seed = seed;
    this.rng = createRng(deriveSeed(seed, 0x9905));
    const criticSizes = [sizes[0]! + 1, this.options.criticHidden, 1];
    this.critic = randomGenome(criticSizes, this.rng);
    this.criticN = this.options.returnNorm ? Float32Array.from(this.critic) : null;
    this.policyNet = new Mlp(sizes, this.A);
    this.criticNet = new Mlp(criticSizes);
    this.policyNet2 = new Mlp(sizes, this.A);
    this.criticNet2 = new Mlp(criticSizes);
    this.outSize = sizes[sizes.length - 1]!;
    this.policyAdam = new Adam(this.theta.length, this.options.lr);
    this.stdAdam = new Adam(this.A, this.options.lr);
    this.criticAdam = new Adam(this.critic.length, this.options.criticLr);
    this.blindCritic();
    if (this.options.sampleCap !== undefined && !(Number.isInteger(this.options.sampleCap) && this.options.sampleCap >= 0)) throw new Error("sampleCap must be a non-negative integer");
  }

  // criticTime false: zeroes the first-layer weights of the time-left input (the last input column), so the critic never sees the time.
  private blindCritic(): void {
    if (this.options.criticTime !== false) return;
    const inputs = this.criticNet.sizes[0]!;
    for (const w of [this.critic, this.criticN]) if (w) for (let h = 0; h < this.criticNet.sizes[1]!; h++) w[h * inputs + inputs - 1] = 0;
  }

  // The critic's forward, backward and Adam step move to a helper thread for the batched update (criticOffload.ts); null puts them back on this thread.
  setCriticOffload(off: CriticOffload | null): void {
    this.offload = off;
  }

  // Scales the policy and log-std Adam steps to options.lr x scale (an lr schedule; the critic keeps criticLr). Not saved: the caller sets it before each update.
  setLrScale(scale: number): void {
    if (!(Number.isFinite(scale) && scale > 0)) throw new Error("lr scale must be positive");
    this.policyAdam.lr = this.options.lr * scale;
    this.stdAdam.lr = this.options.lr * scale;
  }

  // Everything an update changes, so a run can stop and carry on later with identical results (opt-in, JSON safe).
  save(): PpoState {
    return {
      theta: Array.from(this.theta), critic: Array.from(this.critic), logStd: Array.from(this.logStd),
      policyAdam: this.policyAdam.save(), stdAdam: this.stdAdam.save(), criticAdam: this.criticAdam.save(),
      rng: this.rng.state, iter: this.iter, episodesPlayed: this.episodesPlayed, envOffset: this.envOffset,
      ...(this.criticN ? { returnNorm: { ...this.rn, critic: Array.from(this.criticN) } } : {}),
    };
  }

  load(s: PpoState): void {
    if (s.theta.length !== this.theta.length || s.critic.length !== this.critic.length || s.logStd.length !== this.logStd.length) throw new Error("PPO state does not fit");
    assertFinite("PPO weight", s.theta);
    assertFinite("PPO critic weight", s.critic);
    assertFinite("PPO log-std", s.logStd);
    assertFinite("PPO counter", [s.rng, s.iter, s.episodesPlayed, s.envOffset]);
    this.theta.set(s.theta);
    this.critic.set(s.critic);
    this.logStd.set(s.logStd);
    this.policyAdam.load(s.policyAdam);
    this.stdAdam.load(s.stdAdam);
    this.criticAdam.load(s.criticAdam);
    this.rng.state = s.rng;
    this.iter = s.iter;
    this.episodesPlayed = s.episodesPlayed;
    this.envOffset = s.envOffset;
    if (this.criticN && s.returnNorm) {
      const r = s.returnNorm;
      assertFinite("PPO return statistics", [r.mean, r.variance, r.count]);
      if (r.critic.length !== this.criticN.length) throw new Error("PPO state does not fit");
      assertFinite("PPO normalised critic weight", r.critic);
      this.rn = { mean: r.mean, variance: r.variance, count: r.count };
      this.criticN.set(r.critic);
    } else if (this.criticN) {
      this.rn = { mean: 0, variance: 1, count: 0 };
      this.criticN.set(this.critic);
    }
    this.blindCritic();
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
    return this.finish(this.tasks().map((task) => this.play(task)));
  }

  // One update with the episodes played by the scorer's helpers when it has any (the results do not depend on how many).
  async stepWith(player: Pick<Scorer, "rollouts">): Promise<PpoStep> {
    const tasks = this.tasks();
    return this.finish(player.rollouts ? await player.rollouts(tasks) : tasks.map((task) => this.play(task)));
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
      critic: this.critic,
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
  // Each Rollout holds n samples: obs (n x (brain input + time left)), z (n x 2 pre-tanh actions), logp (behaviour log-prob), adv (GAE, raw) and ret (adv + value);
  // reward is the body's episode reward, only reported. The update normalises advantages over the whole batch (after sampleCap), as step() does.
  learn(samples: readonly Rollout[]): PpoStep {
    if (samples.length === 0) throw new Error("learn needs at least one rollout");
    const stride = this.policyNet.sizes[0]! + 1;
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
    const stride = this.policyNet.sizes[0]! + 1;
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
    if (this.options.diag) Object.assign(this.dgrad, { n: 0, critN: 0, klN: 0, pol: 0, crit: 0, clipped: 0, kl: 0, klMax: 0, clipSamples: 0, samples: 0, advMean: mean, advStd: sd, reward: train });
    for (let i = 0; i < n; i++) batch.adv[i] = (batch.adv[i]! - mean) / sd;
    this.update(batch);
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

  // Maps the critic's output layer (last weights row and bias) from output scale (m0, s0) to (m1, s1): out' = (out * s0 + m0 - m1) / s1.
  private rescaleOutput(p: Float32Array, m0: number, s0: number, m1: number, s1: number): void {
    const h = this.options.criticHidden;
    const at = p.length - h - 1;
    for (let i = 0; i < h; i++) p[at + i] = (p[at + i]! * s0) / s1;
    p[at + h] = (p[at + h]! * s0 + m0 - m1) / s1;
  }

  // Folds the batch's returns into the running mean and variance (count capped) and keeps the critic's outputs unchanged (PopArt).
  private updateReturnStats(ret: Float64Array): void {
    const n = ret.length;
    let m = 0;
    for (let i = 0; i < n; i++) m += ret[i]!;
    m /= n;
    let v = 0;
    for (let i = 0; i < n; i++) v += (ret[i]! - m) ** 2;
    v /= n;
    const old = this.rn;
    const count = old.count + n;
    const d = m - old.mean;
    const mean = old.count === 0 ? m : old.mean + (d * n) / count;
    const variance = old.count === 0 ? v : (old.variance * old.count + v * n + (d * d * old.count * n) / count) / count;
    const s0 = sdOf(old.variance);
    this.rn = { mean, variance, count: Math.min(count, RETURN_NORM_COUNT_CAP) };
    this.rescaleOutput(this.criticN!, old.mean, s0, mean, sdOf(variance));
  }

  // Policy loss of sample i after a forward of `net`: writes d(loss)/d(outputs) to dOut, adds the std gradient; false when the sample is clipped (no gradient).
  private policyLoss(b: Batch, i: number, net: Mlp, dOut: Float64Array, gStd: Float64Array): boolean {
    for (let a = 0; a < this.A; a++) this.sd[a] = Math.exp(this.logStd[a]!);
    return this.lossAt(b, i, net.acts[net.sizes.length - 1]!, 0, dOut, 0, gStd);
  }

  // The same for outputs u that start at uOff, with d(loss)/d(outputs) written at dOff. this.sd holds exp(logStd).
  private lossAt(b: Batch, i: number, u: Float64Array, uOff: number, dOut: Float64Array, dOff: number, gStd: Float64Array): boolean {
    const o = this.options;
    const na = this.A;
    let lp = 0;
    for (let a = 0; a < na; a++) {
      const eps = (b.z[i * na + a]! - u[uOff + a]!) / this.sd[a]!;
      lp += -0.5 * eps * eps - this.logStd[a]! - 0.5 * LOG_2PI;
    }
    const ratio = Math.exp(lp - b.logp[i]!);
    this.klSum += ratio - 1 - (lp - b.logp[i]!); // k3 estimator of KL(old, new)
    const A = b.adv[i]!;
    const clipped = (A > 0 && ratio > 1 + o.clip) || (A < 0 && ratio < 1 - o.clip);
    if (o.diag) {
      this.dgrad.samples++;
      if (clipped) this.dgrad.clipSamples++;
    }
    const dLp = clipped ? 0 : -ratio * A; // d(loss)/d(log prob), loss = -min(r A, clip(r) A)
    dOut.fill(0, dOff, dOff + this.outSize);
    for (let a = 0; a < na; a++) {
      const sd = this.sd[a]!;
      const eps = (b.z[i * na + a]! - u[uOff + a]!) / sd;
      dOut[dOff + a] = (dLp * eps) / sd;
      gStd[a] += dLp * (eps * eps - 1) - o.entropy;
    }
    return dLp !== 0;
  }

  // The minibatch order[start ... end) through both nets as matrices; adds the gradients in sample order, as the loop over pairs does.
  private batchedGradients(b: Batch, sp: SparseRows, order: number[], start: number, end: number, cp: Float32Array, gPol: Float64Array, gStd: Float64Array, gCrit: Float64Array, norm: boolean, mu: number, sdR: number, critHere: boolean): void {
    const pol = this.batchPol!;
    const crit = this.batchCrit!;
    const m = end - start;
    for (let a = 0; a < this.A; a++) this.sd[a] = Math.exp(this.logStd[a]!);
    pol.forward(this.theta, b.obs, b.stride, sp, order, start, m);
    if (critHere) crit.forward(cp, b.obs, b.stride, sp, order, start, m);
    const u = pol.out;
    const dOut = pol.outDelta;
    const dV = crit.outDelta;
    const v = crit.out;
    for (let s = 0; s < m; s++) {
      const i = order[start + s]!;
      this.lossAt(b, i, u, s * this.outSize, dOut, s * this.outSize, gStd);
      if (critHere) dV[s] = v[s]! - (norm ? (b.ret[i]! - mu) / sdR : b.ret[i]!);
    }
    pol.backward(this.theta, b.obs, b.stride, sp, gPol);
    if (critHere) crit.backward(cp, b.obs, b.stride, sp, gCrit);
  }

  // With a critic helper, a helper that fails mid-update has already moved the policy and the Adam states, so the update restarts from a copy
  // on this thread (same weights) and the helper stays off from then on.
  private update(b: Batch): void {
    const helper = this.offload;
    if (!helper) return this.updateWith(b, null);
    const saved = this.save(), dgrad = { ...this.dgrad };
    try {
      this.updateWith(b, helper);
    } catch (e) {
      console.warn("critic helper failed, updating on one thread from now on:", (e as Error).message);
      this.offload = null;
      this.load(saved);
      this.dgrad = dgrad;
      this.updateWith(b, null);
    }
  }

  private updateWith(b: Batch, helper: CriticOffload | null): void {
    const o = this.options;
    const gPol = new Float64Array(this.theta.length);
    const gStd = new Float64Array(this.A);
    const gCrit = new Float64Array(this.critic.length);
    const dOut = new Float64Array(this.policyNet.sizes[this.policyNet.sizes.length - 1]!);
    const dOut2 = new Float64Array(dOut.length);
    const dV = new Float64Array(1);
    const dV2 = new Float64Array(1);
    const order = Array.from({ length: b.n }, (_, i) => i);
    const warm = this.iter < (o.criticWarmup ?? 0); // critic-only update: the policy keeps playing but does not move
    let stop = false;
    this.lastEpochs = 0;
    const before = o.diag ? this.diagBatch(b) : null;
    const norm = this.criticN !== null;
    if (norm) this.updateReturnStats(b.ret);
    const cp = this.criticN ?? this.critic; // the parameters the critic trains
    const mu = this.rn.mean;
    const sdR = sdOf(this.rn.variance);
    let sparse: SparseRows | null = null; // the nonzero inputs, found once for the epochs
    if (o.batchedUpdate !== false) {
      const cap = Math.min(b.n, o.minibatch);
      this.batchPol = new MlpBatch(this.policyNet.sizes, this.A, cap);
      this.batchCrit = new MlpBatch(this.criticNet.sizes, 1, cap);
      sparse = new SparseRows(b.obs, b.n, b.stride);
    }
    const off = sparse && this.options.criticTime !== false ? helper : null; // blinding the critic time input happens between steps, so that case stays on this thread
    off?.begin({ sizes: [...this.criticNet.sizes], stride: b.stride, n: b.n, cap: Math.min(b.n, o.minibatch), useNorm: norm, mu, sdR, lr: this.criticAdam.lr, obs: b.obs, ret: b.ret, params: cp, adam: this.criticAdam.save() });
    let pend = false; // the helper holds a stepped-to-be critic gradient
    let stepped = false;
    for (let epoch = 0; epoch < o.epochs && !stop; epoch++) {
      shuffle(order, this.rng);
      off?.setOrder(order);
      this.lastEpochs++;
      for (let start = 0; start < b.n; start += o.minibatch) {
        const end = Math.min(b.n, start + o.minibatch);
        this.klSum = 0;
        gPol.fill(0);
        gStd.fill(0);
        if (off) {
          off.run(start, end, pend);
          pend = false;
        } else gCrit.fill(0);
        if (sparse) this.batchedGradients(b, sparse, order, start, end, cp, gPol, gStd, gCrit, norm, mu, sdR, !off);
        // Samples go through the nets in pairs; the gradient still adds in sample order.
        else for (let s = start; s < end; s += 2) {
          const pair = s + 1 < end;
          const i0 = order[s]!;
          const i1 = pair ? order[s + 1]! : i0;
          if (pair) Mlp.forward2(this.policyNet, this.policyNet2, this.theta, b.obs, i0 * b.stride, i1 * b.stride);
          else this.policyNet.forward(this.theta, b.obs, i0 * b.stride);
          const hit0 = this.policyLoss(b, i0, this.policyNet, dOut, gStd);
          const hit1 = pair && this.policyLoss(b, i1, this.policyNet2, dOut2, gStd);
          if (hit0 && hit1) Mlp.backward2(this.policyNet, this.policyNet2, this.theta, dOut, dOut2, gPol);
          else if (hit0) this.policyNet.backward(this.theta, dOut, gPol);
          else if (hit1) this.policyNet2.backward(this.theta, dOut2, gPol);
          if (pair) {
            Mlp.forward2(this.criticNet, this.criticNet2, cp, b.obs, i0 * b.stride, i1 * b.stride);
            dV[0] = this.criticNet.acts[2]![0]! - (norm ? (b.ret[i0]! - mu) / sdR : b.ret[i0]!);
            dV2[0] = this.criticNet2.acts[2]![0]! - (norm ? (b.ret[i1]! - mu) / sdR : b.ret[i1]!);
            Mlp.backward2(this.criticNet, this.criticNet2, cp, dV, dV2, gCrit);
          } else {
            dV[0] = this.criticNet.forward(cp, b.obs, i0 * b.stride)[0]! - (norm ? (b.ret[i0]! - mu) / sdR : b.ret[i0]!);
            this.criticNet.backward(cp, dV, gCrit);
          }
        }
        const m = end - start;
        this.lastKl = this.klSum / m;
        if (o.diag) {
          this.dgrad.kl += this.lastKl;
          this.dgrad.klN++;
          this.dgrad.klMax = Math.max(this.dgrad.klMax, this.lastKl);
        }
        // The policy moved too far from the one that played: no step from this minibatch and no more epochs.
        if (o.targetKl > 0 && this.lastKl > 1.5 * o.targetKl) {
          stop = true;
          break;
        }
        // A non-finite gradient (a numeric blow-up) would poison the weights for good through Adam, so that minibatch is skipped.
        const rec = o.diag ? { norm: 0 } : null;
        const okPol = clipNorm(gPol, m, rec);
        if (rec && okPol) {
          this.dgrad.n++;
          this.dgrad.pol += rec.norm;
          if (rec.norm > MAX_GRAD_NORM) this.dgrad.clipped++;
        }
        const okStd = okPol && clipNorm(gStd, m);
        let okCrit: boolean;
        if (off) {
          const c = off.collect();
          okCrit = okStd && c.ok;
          if (rec && okCrit) rec.norm = c.norm;
        } else okCrit = okStd && clipNorm(gCrit, m, rec);
        if (!okCrit) continue;
        if (rec) {
          this.dgrad.critN++;
          this.dgrad.crit += rec.norm;
        }
        if (!warm) {
          this.policyAdam.step(this.theta, gPol);
          if (o.anchor) {
            const k = this.policyAdam.lr * o.anchor;
            for (let i = 0; i < this.theta.length; i++) this.theta[i]! -= k * (this.theta[i]! - this.start[i]!);
          }
          this.stdAdam.step(this.logStd, gStd);
        }
        if (off) pend = true;
        else {
          this.criticAdam.step(cp, gCrit);
          this.blindCritic();
        }
        stepped = true;
        if (this.criticN && !off) {
          this.critic.set(this.criticN);
          this.rescaleOutput(this.critic, 0, 1, -mu / sdR, 1 / sdR); // normalised -> raw: out * sd + mu
        }
        if (!warm) for (let a = 0; a < this.A; a++) this.logStd[a] = Math.min(LOG_STD_RANGE[1], Math.max(o.logStdMin ?? LOG_STD_RANGE[0], this.logStd[a]!));
      }
    }
    if (off) {
      const done = off.finish(pend);
      cp.set(done.params);
      this.criticAdam.load(done.adam);
      if (this.criticN && stepped) {
        this.critic.set(this.criticN);
        this.rescaleOutput(this.critic, 0, 1, -mu / sdR, 1 / sdR);
      }
    }
    if (before) this.lastDiag = this.diagFinish(before);
  }

  // Batch statistics at the start of an update: hidden-unit saturation and the critic's explained variance, on an evenly spaced subsample.
  private diagBatch(b: Batch): { saturated: number[]; explainedVar: number } {
    const sizes = this.policyNet.sizes;
    const hidden = sizes.length - 2;
    const sat = new Array<number>(hidden).fill(0);
    const k = Math.min(b.n, DIAG_SAMPLES);
    let sy = 0;
    let syy = 0;
    let sr = 0;
    for (let j = 0; j < k; j++) {
      const i = Math.floor((j * b.n) / k);
      this.policyNet.forward(this.theta, b.obs, i * b.stride);
      for (let l = 0; l < hidden; l++) {
        const a = this.policyNet.acts[l + 1]!;
        let c = 0;
        for (let u = 0; u < a.length; u++) if (Math.abs(a[u]!) > SAT_ACT) c++;
        sat[l]! += c / a.length / k;
      }
      const v = this.criticNet.forward(this.critic, b.obs, i * b.stride)[0]!;
      const e = b.ret[i]! - v;
      sy += b.ret[i]!;
      syy += b.ret[i]! ** 2;
      sr += e * e;
    }
    const varY = syy / k - (sy / k) ** 2;
    return { saturated: sat, explainedVar: varY > 1e-12 ? 1 - sr / k / varY : 0 };
  }

  private diagFinish(before: { saturated: number[]; explainedVar: number }): PpoDiag {
    const sizes = this.policyNet.sizes;
    const layerNorm: number[] = [];
    const layerMax: number[] = [];
    let at = 0;
    for (let l = 0; l + 1 < sizes.length; l++) {
      const len = (sizes[l]! + 1) * sizes[l + 1]!;
      let sq = 0;
      let mx = 0;
      for (let i = at; i < at + len; i++) {
        const w = this.theta[i]!;
        sq += w * w;
        mx = Math.max(mx, Math.abs(w));
      }
      layerNorm.push(Math.sqrt(sq));
      layerMax.push(mx);
      at += len;
    }
    const d = this.dgrad;
    const mb = Math.max(1, d.n);
    return {
      layerNorm, layerMax, saturated: before.saturated, gradNorm: d.pol / mb, criticGradNorm: d.crit / Math.max(1, d.critN), clipActive: d.clipped / mb, logStd: Array.from(this.logStd),
      kl: d.kl / Math.max(1, d.klN), klMax: d.klMax, clipFrac: d.clipSamples / Math.max(1, d.samples), explainedVar: before.explainedVar, advMean: d.advMean, advStd: d.advStd, reward: d.reward, samples: d.samples / Math.max(1, this.lastEpochs), epochs: this.lastEpochs,
    };
  }
}

// PPO behind the Trainer interface, for the Arena: updates run on this thread, the episodes and held-out checks on the scorer's helpers.
// A step is one update; its "best" is the update's best episode and its genome the current policy.
export class BackpropTrainer implements RlTrainer {
  readonly ppo: Ppo;
  private scorer: Scorer;
  private envs: number;

  constructor(learner: Learner, envs: readonly EnvSpec[], options: Partial<PpoOptions>, scorer: Scorer, seed: number, pool: readonly PoolEntry[] | null, library: Library | null) {
    this.ppo = new Ppo(envs, learner, layerSizes(layoutConfig(envs[0]!.world), learner.plan), options, seed, pool, library);
    this.scorer = scorer;
    this.envs = envs.length;
  }

  get iter(): number {
    return this.ppo.iter;
  }

  get theta(): Float32Array {
    return this.ppo.theta;
  }

  setEnvs(scorer: Scorer, envs: readonly EnvSpec[]): void {
    this.scorer = scorer;
    this.envs = envs.length;
    this.ppo.setEnvs(envs);
  }

  async step(): Promise<StepResult> {
    const s = await this.ppo.stepWith(this.scorer);
    return { iter: s.iter, train: s.train, best: s.best, bestGenome: Float32Array.from(this.ppo.theta) };
  }

  // Self-play rivals are the current policy, as in the updates' episodes (a mirror of the learner).
  async held(seeds: readonly number[]): Promise<Score> {
    this.scorer.setLeague?.([this.ppo.theta]);
    return (await scoreGenomes(this.scorer, this.envs, [this.ppo.theta], seeds))[0]!;
  }
}

// Averages the summed gradient over m samples and caps its norm; false when it is not finite.
export function clipNorm(g: Float64Array, m: number, rec: { norm: number } | null = null): boolean {
  let sq = 0;
  for (let i = 0; i < g.length; i++) sq += (g[i]! / m) ** 2;
  if (!Number.isFinite(sq)) return false;
  if (rec) rec.norm = Math.sqrt(sq);
  const scale = Math.min(1, MAX_GRAD_NORM / (Math.sqrt(sq) + 1e-12)) / m;
  for (let i = 0; i < g.length; i++) g[i] *= scale;
  return true;
}

function shuffle(a: number[], rng: Rng): void {
  for (let i = a.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
}
