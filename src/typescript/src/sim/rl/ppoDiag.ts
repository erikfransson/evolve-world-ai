import { MAX_GRAD_NORM } from "./adam.ts";
import { Mlp } from "./mlp.ts";

// What one update looked like, for finding out why learning stalls (PpoOptions.diag).
export interface PpoDiag {
  layerNorm: number[]; // L2 norm of each policy layer's weights and biases
  layerMax: number[]; // max |w| of each layer
  saturated: number[]; // per hidden layer, share of units with |pre-activation| > 2.5 on the batch (sampled)
  gradNorm: number; // mean pre-clip policy gradient norm over the update's minibatches (per-sample mean)
  criticGradNorm: number; // set when the critic's half is done (Critic.settle)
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

const SAT_ACT = Math.tanh(2.5); // a tanh unit with |pre-activation| above 2.5 outputs more than this
const DIAG_SAMPLES = 1024; // samples the batch statistics look at

type Net = { sizes: readonly number[]; weights: Float32Array };

// Batch statistics at the start of an update: hidden-unit saturation and the critic's explained variance, on an evenly spaced subsample.
export function batchStats(policy: Net, critic: Net, b: { obs: Float32Array; stride: number; ret: Float64Array; n: number }): Pick<PpoDiag, "saturated" | "explainedVar"> {
  const policyNet = new Mlp(policy.sizes);
  const criticNet = new Mlp(critic.sizes);
  const hidden = policy.sizes.length - 2;
  const sat = new Array<number>(hidden).fill(0);
  const k = Math.min(b.n, DIAG_SAMPLES);
  let sy = 0;
  let syy = 0;
  let sr = 0;
  for (let j = 0; j < k; j++) {
    const i = Math.floor((j * b.n) / k);
    policyNet.forward(policy.weights, b.obs, i * b.stride);
    for (let l = 0; l < hidden; l++) {
      const a = policyNet.acts[l + 1]!;
      let c = 0;
      for (let u = 0; u < a.length; u++) if (Math.abs(a[u]!) > SAT_ACT) c++;
      sat[l]! += c / a.length / k;
    }
    const v = criticNet.forward(critic.weights, b.obs, i * b.stride)[0]!;
    const e = b.ret[i]! - v;
    sy += b.ret[i]!;
    syy += b.ret[i]! ** 2;
    sr += e * e;
  }
  const varY = syy / k - (sy / k) ** 2;
  return { saturated: sat, explainedVar: varY > 1e-12 ? 1 - sr / k / varY : 0 };
}

type Before = Pick<PpoDiag, "saturated" | "explainedVar" | "advMean" | "advStd" | "reward">; // known when the update starts

// Gathers one update's PpoDiag while the policy trains.
export class DiagRun {
  private readonly before: Before;
  private samples = 0;
  private clipped = 0;
  private minibatches = 0;
  private kl = 0;
  private klMax = 0;
  private steps = 0;
  private norms = 0;
  private cut = 0;

  constructor(before: Before) {
    this.before = before;
  }

  sample(clipped: boolean): void {
    this.samples++;
    if (clipped) this.clipped++;
  }

  minibatch(kl: number): void {
    this.minibatches++;
    this.kl += kl;
    this.klMax = Math.max(this.klMax, kl);
  }

  // The policy gradient's norm before the cut.
  step(gradNorm: number): void {
    this.steps++;
    this.norms += gradNorm;
    if (gradNorm > MAX_GRAD_NORM) this.cut++;
  }

  finish(theta: Float32Array, sizes: readonly number[], logStd: Float64Array, epochs: number): PpoDiag {
    const layerNorm: number[] = [];
    const layerMax: number[] = [];
    let at = 0;
    for (let l = 0; l + 1 < sizes.length; l++) {
      const len = (sizes[l]! + 1) * sizes[l + 1]!;
      let sq = 0;
      let mx = 0;
      for (let i = at; i < at + len; i++) {
        const w = theta[i]!;
        sq += w * w;
        mx = Math.max(mx, Math.abs(w));
      }
      layerNorm.push(Math.sqrt(sq));
      layerMax.push(mx);
      at += len;
    }
    const { saturated, explainedVar, advMean, advStd, reward } = this.before;
    const steps = Math.max(1, this.steps);
    return {
      layerNorm, layerMax, saturated, gradNorm: this.norms / steps, criticGradNorm: 0, clipActive: this.cut / steps, logStd: Array.from(logStd),
      kl: this.kl / Math.max(1, this.minibatches), klMax: this.klMax, clipFrac: this.clipped / Math.max(1, this.samples), explainedVar, advMean, advStd, reward,
      samples: this.samples / Math.max(1, epochs), epochs,
    };
  }
}
