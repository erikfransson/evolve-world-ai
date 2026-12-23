import { createRng } from "../rng.ts";
import { Adam, clipNorm, shuffle } from "./adam.ts";
import type { AdamState } from "./adam.ts";
import { MlpBatch, SparseRows } from "./mlpBatch.ts";

// The critic's half of a PPO update: a pure function of its job, so it runs on any thread with the same result. Ppo keeps the policy's half.

export interface CriticJob {
  sizes: readonly number[]; // [inputs, hidden, 1]; the last input is the time left
  obs: Float32Array; // samples x inputs
  ret: Float64Array; // each sample's return
  epochs: number;
  minibatch: number;
  steps: number; // minibatches to train on at most (the policy's, when the KL stopped it), Infinity for all
  order: number; // the generator state the epochs' sample orders are drawn from, the same as the policy's
  norm: { mean: number; sd: number } | null; // the critic learns (return - mean) / sd
  blind: boolean; // the critic does not see the time left
  lr: number;
  params: Float32Array;
  adam: AdamState;
}

export interface CriticResult {
  params: Float32Array;
  adam: AdamState;
  stepped: boolean; // false when every gradient was non-finite or there was no minibatch
  gradNorm: number; // mean gradient norm before the cut, over the minibatches that stepped
}

// Trains critics somewhere else, one job at a time; run rejects when that place failed. After close a running job never settles.
export interface CriticRunner {
  run(job: CriticJob): Promise<CriticResult>;
  close(): void;
}

// Zeroes the first-layer weights of the time-left input (the last one), so the critic sees a constant.
export function blindTime(params: Float32Array, sizes: readonly number[]): void {
  const inputs = sizes[0]!;
  for (let h = 0; h < sizes[1]!; h++) params[h * inputs + inputs - 1] = 0;
}

// sparse: the samples' nonzero inputs, when the caller has them already.
export function trainCritic(job: CriticJob, sparse?: SparseRows): CriticResult {
  const { obs, ret, norm, sizes } = job;
  const n = ret.length;
  const inputs = sizes[0]!;
  const rows = sparse ?? new SparseRows(obs, n, inputs);
  const net = new MlpBatch(sizes, 1, Math.min(n, job.minibatch));
  const params = Float32Array.from(job.params);
  const adam = new Adam(params.length, job.lr);
  adam.load(job.adam);
  const grad = new Float64Array(params.length);
  const rec = { norm: 0 };
  const order = Int32Array.from({ length: n }, (_, i) => i);
  const rng = createRng(0);
  rng.state = job.order;
  let done = 0;
  let stepped = 0;
  let norms = 0;
  for (let epoch = 0; epoch < job.epochs && done < job.steps; epoch++) {
    shuffle(order, rng);
    for (let start = 0; start < n && done < job.steps; start += job.minibatch, done++) {
      const m = Math.min(n - start, job.minibatch);
      net.forward(params, obs, inputs, rows, order, start, m);
      const v = net.out;
      const dV = net.outDelta;
      for (let s = 0; s < m; s++) {
        const r = ret[order[start + s]!]!;
        dV[s] = v[s]! - (norm ? (r - norm.mean) / norm.sd : r);
      }
      grad.fill(0);
      net.backward(params, obs, inputs, rows, grad);
      if (!clipNorm(grad, m, rec)) continue; // as the policy's half: a non-finite gradient is skipped
      adam.step(params, grad);
      if (job.blind) blindTime(params, job.sizes);
      stepped++;
      norms += rec.norm;
    }
  }
  return { params, adam: adam.save(), stepped: stepped > 0, gradNorm: norms / Math.max(1, stepped) };
}
