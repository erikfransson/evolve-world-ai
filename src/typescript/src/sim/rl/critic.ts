import { randomGenome } from "../brain.ts";
import type { Rng } from "../types.ts";
import { Adam } from "./adam.ts";
import type { AdamState } from "./adam.ts";
import { blindTime, trainCritic } from "./criticTrain.ts";
import type { CriticJob, CriticResult, CriticRunner } from "./criticTrain.ts";
import type { SparseRows } from "./mlpBatch.ts";
import { assertFinite } from "./resume.ts";

const RETURN_SD_FLOOR = 1e-3; // a near-constant batch must not blow the normalised targets up
const sdOf = (variance: number): number => Math.max(Math.sqrt(variance), RETURN_SD_FLOOR);
const RETURN_NORM_COUNT_CAP = 1e5; // samples the running return statistics average over, so they follow a drifting scale

export interface CriticState {
  critic: number[];
  criticAdam: AdamState;
  returnNorm?: { mean: number; variance: number; count: number; critic: number[] }; // only with PpoOptions.returnNorm; critic is the trained normalised copy
}

// Ppo's critic: its weights and optimiser, the return statistics (returnNorm) and the half of the last update that may still train on a runner.
export class Critic {
  readonly sizes: readonly number[]; // [inputs, hidden, 1]; the last input is the time left
  readonly raw: Float32Array; // the weights whose output is the return
  private readonly normed: Float32Array | null; // with returnNorm: the trained copy, whose output is the normalised return; `raw` is derived from it
  private stats = { mean: 0, variance: 1, count: 0 }; // running return statistics (returnNorm)
  private readonly adam: Adam;
  private readonly blind: boolean; // the critic never sees the time
  private runner: CriticRunner | null = null; // trains the critic on another thread (same numbers)
  private training: Promise<void> | null = null; // the last update's half, while the runner has it

  constructor(sizes: readonly number[], o: { lr: number; returnNorm: boolean; blind: boolean }, rng: Rng) {
    this.sizes = sizes;
    this.raw = randomGenome(sizes, rng);
    this.normed = o.returnNorm ? Float32Array.from(this.raw) : null;
    this.adam = new Adam(this.raw.length, o.lr);
    this.blind = o.blind;
    this.hideTime();
  }

  private hideTime(): void {
    if (this.blind) for (const w of [this.raw, this.normed]) if (w) blindTime(w, this.sizes);
  }

  // With a runner, an update returns once the policy is trained, and the critic trains on elsewhere: the next rollouts can start at once and take
  // their values from `late` when it resolves. Everything else that reads the critic needs settle() first. null trains it on this thread.
  setRunner(runner: CriticRunner | null): void {
    this.runner = runner;
  }

  // The weights after the last update, null while they still train; then `late` resolves to them.
  get ready(): Float32Array | null {
    return this.training ? null : this.raw;
  }

  get late(): Promise<Float32Array> | undefined {
    return this.training?.then(() => this.raw);
  }

  // Resolves once the last update is complete. A runner that failed is dropped and its half trained here.
  async settle(): Promise<void> {
    await this.training;
  }

  assertSettled(): void {
    if (this.training) throw new Error("the critic is still training, await settle() first");
  }

  // Starts the critic's half of an update; the returned function ends it once the policy's half is done, here or on the runner (see settle).
  // It takes the number of minibatches the policy trained on, the samples' nonzero inputs and what to do with the mean gradient norm.
  // order: the generator state the policy draws its sample orders from. mayStop: a KL stop can end the policy's half early, so a runner has to wait for it.
  begin(b: { obs: Float32Array; ret: Float64Array }, o: { epochs: number; minibatch: number; order: number; mayStop: boolean }): (steps: number, sparse: SparseRows, trained: (gradNorm: number) => void) => void {
    if (this.normed) this.updateStats(this.normed, b.ret);
    const job: CriticJob = {
      sizes: this.sizes, obs: b.obs, ret: b.ret, epochs: o.epochs, minibatch: o.minibatch, steps: Infinity, order: o.order,
      norm: this.normed ? { mean: this.stats.mean, sd: sdOf(this.stats.variance) } : null, blind: this.blind, lr: this.adam.lr, params: this.normed ?? this.raw, adam: this.adam.save(),
    };
    const early = o.mayStop ? undefined : this.runner?.run(job);
    return (steps, sparse, trained) => {
      job.steps = steps;
      const adopt = (r: CriticResult): void => {
        this.adopt(job, r);
        trained(r.gradNorm);
      };
      const running = early ?? this.runner?.run(job);
      if (!running) return adopt(trainCritic(job, sparse));
      this.training = running
        .catch((e: unknown) => {
          console.warn("the critic helper failed, training the critic on this thread from now on:", e);
          this.runner = null;
          return trainCritic(job);
        })
        .then((r) => {
          adopt(r);
          this.training = null;
        });
    };
  }

  private adopt(job: CriticJob, r: CriticResult): void {
    this.adam.load(r.adam);
    if (!r.stepped) return;
    this.raw.set(r.params);
    if (this.normed && job.norm) {
      this.normed.set(r.params);
      this.rescaleOutput(this.raw, 0, 1, -job.norm.mean / job.norm.sd, 1 / job.norm.sd); // normalised -> raw: out * sd + mean
    }
  }

  // Maps the output layer (last weights row and bias) from output scale (m0, s0) to (m1, s1): out' = (out * s0 + m0 - m1) / s1.
  private rescaleOutput(p: Float32Array, m0: number, s0: number, m1: number, s1: number): void {
    const h = this.sizes[1]!;
    const at = p.length - h - 1;
    for (let i = 0; i < h; i++) p[at + i] = (p[at + i]! * s0) / s1;
    p[at + h] = (p[at + h]! * s0 + m0 - m1) / s1;
  }

  // Folds the batch's returns into the running mean and variance (count capped) and keeps the outputs of the normalised copy unchanged (PopArt).
  private updateStats(normed: Float32Array, ret: Float64Array): void {
    const n = ret.length;
    let m = 0;
    for (let i = 0; i < n; i++) m += ret[i]!;
    m /= n;
    let v = 0;
    for (let i = 0; i < n; i++) v += (ret[i]! - m) ** 2;
    v /= n;
    const old = this.stats;
    const count = old.count + n;
    const d = m - old.mean;
    const mean = old.count === 0 ? m : old.mean + (d * n) / count;
    const variance = old.count === 0 ? v : (old.variance * old.count + v * n + (d * d * old.count * n) / count) / count;
    this.stats = { mean, variance, count: Math.min(count, RETURN_NORM_COUNT_CAP) };
    this.rescaleOutput(normed, old.mean, sdOf(old.variance), mean, sdOf(variance));
  }

  save(): CriticState {
    this.assertSettled();
    return { critic: Array.from(this.raw), criticAdam: this.adam.save(), ...(this.normed ? { returnNorm: { ...this.stats, critic: Array.from(this.normed) } } : {}) };
  }

  load(s: CriticState): void {
    this.assertSettled();
    if (s.critic.length !== this.raw.length) throw new Error("PPO state does not fit");
    assertFinite("PPO critic weight", s.critic);
    const r = s.returnNorm;
    if (this.normed && r) {
      assertFinite("PPO return statistics", [r.mean, r.variance, r.count]);
      if (r.critic.length !== this.normed.length) throw new Error("PPO state does not fit");
      assertFinite("PPO normalised critic weight", r.critic);
    }
    this.adam.load(s.criticAdam);
    this.raw.set(s.critic);
    this.stats = this.normed && r ? { mean: r.mean, variance: r.variance, count: r.count } : { mean: 0, variance: 1, count: 0 };
    this.normed?.set(r ? r.critic : s.critic);
    this.hideTime();
  }
}
