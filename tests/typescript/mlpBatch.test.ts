import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { layoutConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { MlpBatch, MlpForward, SparseRows } from "../../src/typescript/src/sim/rl/mlpBatch.ts";
import { Mlp } from "../../src/typescript/src/sim/rl/mlp.ts";
import { Ppo } from "../../src/typescript/src/sim/rl/ppo.ts";
import type { PpoOptions } from "../../src/typescript/src/sim/rl/ppo.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { MlpKernel } from "../../src/typescript/src/sim/rl/mlpKernel.ts";
import { setWasmDisabled } from "../../src/typescript/src/sim/wasm/loader.ts";
import { backward } from "./mlpReference.ts";
import { rlGeneratedSource } from "../../src/typescript/scripts/buildRlWasm.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const bits = (a: ArrayLike<number>): string => Buffer.from(Float64Array.from(a).buffer).toString("hex");

describe("MlpBatch", () => {
  afterEach(() => setWasmDisabled(false));

  it("mlpKernel.generated.ts matches mlpBatch.wat (run `node scripts/buildRlWasm.ts` after editing it)", async () => {
    const committed = readFileSync(new URL("../../src/typescript/src/sim/rl/mlpKernel.generated.ts", import.meta.url), "utf8");
    expect(await rlGeneratedSource()).toBe(committed);
  });

  // The one-sample loops and the batch must agree on every bit: outputs, and gradients summed in sample order; on the WebAssembly kernel and on the JS loops.
  const check = (sizes: number[], used: number, m: number, extraColumn: boolean, seed: number): void => {
    for (const wasm of [true, false]) {
      setWasmDisabled(!wasm);
      checkOne(sizes, used, m, extraColumn, seed, wasm);
    }
  };
  const checkOne = (sizes: number[], used: number, m: number, extraColumn: boolean, seed: number, wasm: boolean): void => {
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
      backward(net, params, dOut.subarray(s * nOut, (s + 1) * nOut), gOld);
    }

    const batch = new MlpBatch(sizes, used, m);
    const sp = new SparseRows(obs, n, stride);
    expect(sp.kernel !== null).toBe(wasm);
    batch.forward(params, obs, stride, sp, order, start, m);
    new MlpBatch(sizes, used, 4000).forward(params, obs, stride, sp, order, start, m); // grows the kernel memory, as the critic's first forward does in Ppo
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
  it("matches with every output used (memory targets as actions), even and odd output counts", () => {
    check([20, 12, 12, 4], 4, 11, true, 6);
    check([20, 12, 5], 5, 7, true, 7);
  });
  it("matches with a batch of a single tile and with a batch smaller than a tile", () => {
    check([20, 12, 12, 4], 2, 4, true, 3);
    check([20, 12, 12, 4], 2, 3, true, 4);
    check([9, 7, 5, 3], 3, 6, false, 5); // odd widths hit the row remainders
  });
});

describe("MlpForward", () => {
  afterEach(() => setWasmDisabled(false));
  // The rollout's kernel forward against Mlp.forward on every row, bit for bit: policy nets (turn and thrust, all outputs), critic, a net without hidden layer.
  it("matches Mlp.forward bit for bit, over several runs of different row counts and on a reused kernel", () => {
    for (const [sizes, used, seed] of [[[20, 12, 12, 4], 2, 1], [[20, 12, 12, 4], 4, 2], [[21, 32, 1], 1, 3], [[9, 5], 3, 4], [[8, 7, 3], 3, 5]] as [number[], number, number][]) {
      const rng = createRng(seed);
      const params = Float32Array.from(randomGenome(sizes, rng));
      const nIn = sizes[0]!;
      const obs = new Float32Array(40 * (nIn + 1));
      for (let k = 0; k < obs.length; k++) obs[k] = rng.next() < 0.3 ? rng.next() * 2 - 1 : rng.next() < 0.1 ? 1 : 0;
      obs[0] = -0; // a signed zero input is skipped as in the JS loop
      const net = new Mlp(sizes, used);
      const f = MlpForward.create(sizes, used, params, 9)!;
      expect(f).not.toBeNull();
      let r0 = 0;
      for (const m of [9, 1, 0, 5]) {
        for (let r = 0; r < m; r++) expect(f.add(obs, (r0 + r) * (nIn + 1))).toBe(r);
        f.run();
        for (let r = 0; r < m; r++) expect(bits(f.out.subarray(r * f.outStride, r * f.outStride + used))).toBe(bits(net.forward(params, obs, (r0 + r) * (nIn + 1)).subarray(0, used)));
        r0 += m;
      }
      expect(() => { for (let r = 0; r < 10; r++) f.add(obs, 0); }).toThrow(RangeError);
      f.release(); // the next shape reuses this kernel and its stale memory
    }
  });
  it("is null without WebAssembly", () => {
    setWasmDisabled(true);
    expect(MlpForward.create([4, 2], 2, new Float32Array(10), 1)).toBeNull();
  });
});

describe("MlpKernel memory limits", () => {
  afterEach(() => setWasmDisabled(false));

  it("throws a RangeError instead of wrapping the int32 bump pointer past 2 GB", () => {
    const k = MlpKernel.create()!;
    expect(() => k.alloc(2 ** 31 + 1024)).toThrow(RangeError);
    expect(k.alloc(64)).toBe(0); // the failed alloc did not move the pointer
  });

  it("falls back to the JS loops, with the same numbers, when the kernel memory runs out", () => {
    const sizes = [20, 12, 4];
    const rng = createRng(5);
    const params = Float32Array.from(randomGenome(sizes, rng));
    const n = 9, obs = new Float32Array(n * 20);
    for (let k = 0; k < obs.length; k++) obs[k] = rng.next() < 0.3 ? rng.next() - 0.5 : 0;
    const order = Int32Array.from({ length: n }, (_, i) => i);
    const run = (limit: boolean): string => {
      const sp = new SparseRows(obs, n, 20);
      if (limit) sp.kernel!.alloc = () => { throw new RangeError("kernel memory limit"); };
      const net = new MlpBatch(sizes, 2, n);
      net.forward(params, obs, 20, sp, order, 0, n);
      return bits(net.out);
    };
    setWasmDisabled(true);
    const js = run(false);
    setWasmDisabled(false);
    expect(run(true)).toBe(js);
    expect(run(false)).toBe(js);
  });
});

describe("Ppo update", () => {
  const env = { ...envById("nibble")!, seconds: 3 };
  const learner = randomLearner(env, 1);
  const sizes = layerSizes(layoutConfig(env.world), learner.plan);
  // The state after four updates: theta, critic, log-std, all three Adam states, rng, counters and diagnostics.
  const run = (options: Partial<PpoOptions>): string => {
    const p = new Ppo([env], learner, sizes, { episodes: 2, epochs: 2, minibatch: 64, ...options }, 7, null, null);
    for (let k = 0; k < 4; k++) p.step();
    return createHash("sha256").update(JSON.stringify([p.save(), p.lastKl, p.lastEpochs, p.lastDiag])).digest("hex").slice(0, 16);
  };
  afterEach(() => setWasmDisabled(false));

  // The hashes come from the one-sample loops the matrices replaced.
  for (const [name, options, hash] of [
    ["defaults", {}, "f0bdaf880f387127"],
    ["an odd minibatch, return normalisation, diagnostics and a KL stop", { minibatch: 37, returnNorm: true, diag: true, targetKl: 0.01, logStd: -1.2 }, "ee7a58f2495dac87"],
    ["the sample cap and a long-horizon discount", { sampleCap: 150, gamma: 0.9997, lambda: 0.995, entropy: 0.001 }, "6862c61759357ab7"],
  ] as [string, Partial<PpoOptions>, string][]) {
    it(`trains the same weights as the one-sample loops, with and without WebAssembly: ${name}`, () => {
      expect(run(options)).toBe(hash);
      setWasmDisabled(true);
      expect(run(options)).toBe(hash);
    });
  }
});
