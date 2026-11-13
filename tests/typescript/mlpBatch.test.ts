import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { layoutConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { MlpBatch, SparseRows } from "../../src/typescript/src/sim/rl/mlpBatch.ts";
import { Mlp, Ppo } from "../../src/typescript/src/sim/rl/ppo.ts";
import type { PpoOptions } from "../../src/typescript/src/sim/rl/ppo.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";

const bits = (a: ArrayLike<number>): string => Buffer.from(Float64Array.from(a).buffer).toString("hex");

describe("MlpBatch", () => {
  // The one-sample loops and the batch must agree on every bit: outputs, and gradients summed in sample order.
  const check = (sizes: number[], used: number, m: number, extraColumn: boolean, seed: number): void => {
    const rng = createRng(seed);
    const params = Float32Array.from(randomGenome(sizes, rng));
    const stride = sizes[0]! + (extraColumn ? 1 : 0);
    const n = m + 5;
    const obs = new Float32Array(n * stride);
    for (let k = 0; k < obs.length; k++) obs[k] = rng.next() < 0.3 ? rng.next() * 2 - 1 : 0;
    const order = Array.from({ length: n }, (_, i) => i).reverse(); // not the identity
    const start = 2;
    const nOut = sizes[sizes.length - 1]!;
    const dOut = Float64Array.from({ length: m * nOut }, (_, k) => (k % nOut < used && rng.next() > 0.2 ? rng.next() - 0.5 : 0));

    const net = new Mlp(sizes, used);
    const gOld = Float64Array.from({ length: params.length }, () => 0);
    const outOld: number[] = [];
    for (let s = 0; s < m; s++) {
      net.forward(params, obs, order[start + s]! * stride);
      for (let j = 0; j < used; j++) outOld.push(net.acts[sizes.length - 1]![j]!);
      net.backward(params, dOut.subarray(s * nOut, (s + 1) * nOut), gOld);
    }

    const batch = new MlpBatch(sizes, used, m);
    const sp = new SparseRows(obs, n, stride);
    batch.forward(params, obs, stride, sp, order, start, m);
    batch.outDelta.set(dOut);
    const gNew = new Float64Array(params.length);
    batch.backward(params, obs, stride, sp, gNew);
    const outNew: number[] = [];
    for (let s = 0; s < m; s++) for (let j = 0; j < used; j++) outNew.push(batch.out[s * nOut + j]!);
    expect(bits(outNew)).toBe(bits(outOld));
    expect(bits(gNew)).toBe(bits(gOld));
  };

  it("matches the one-sample policy net bit for bit (odd batch, extra input column)", () => check([20, 12, 12, 4], 2, 11, true, 1));
  it("matches the one-sample critic bit for bit", () => check([21, 32, 1], 1, 13, false, 2));
  it("matches with a batch of a single tile and with a batch smaller than a tile", () => {
    check([20, 12, 12, 4], 2, 4, true, 3);
    check([20, 12, 12, 4], 2, 3, true, 4);
    check([9, 7, 5, 3], 3, 6, false, 5); // odd widths hit the row remainders
  });
});

describe("Ppo batched update", () => {
  const env = { ...envById("nibble")!, seconds: 3 };
  const learner = randomLearner(env, 1);
  const sizes = layerSizes(layoutConfig(env.world), learner.plan);
  const run = (batchedUpdate: boolean, options: Partial<PpoOptions>): string => {
    const p = new Ppo([env], learner, sizes, { episodes: 2, epochs: 2, minibatch: 64, batchedUpdate, ...options }, 7, null, null);
    for (let k = 0; k < 4; k++) p.step();
    return JSON.stringify([p.save(), p.lastKl, p.lastEpochs, p.lastDiag]); // theta, critic, log-std, all three Adam states, rng, counters
  };

  it("gives the same theta, critic and Adam state as the one-sample loops after four updates", () => {
    expect(run(true, {})).toBe(run(false, {}));
  });

  it("does so with an odd minibatch, return normalisation, diagnostics and a KL stop", () => {
    const o = { minibatch: 37, returnNorm: true, diag: true, targetKl: 0.01, logStd: -1.2 };
    expect(run(true, o)).toBe(run(false, o));
  });

  it("does so with the sample cap and a long-horizon discount", () => {
    const o = { sampleCap: 150, gamma: 0.9997, lambda: 0.995, entropy: 0.001 };
    expect(run(true, o)).toBe(run(false, o));
  });
});
