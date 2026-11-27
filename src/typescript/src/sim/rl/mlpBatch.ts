import { fastTanh } from "../brain.ts";
import { MlpKernel } from "./mlpKernel.ts";
import type { MlpExports } from "./mlpKernel.ts";
import { wasmAvailable } from "../wasm/loader.ts";

// Batched forward and backward of an MLP in the brain's genome layout, for the PPO update (WP11).
// Every sum adds in the same order as Mlp.forward and Mlp.backward (inputs in index order, gradient entries in sample order, delta sums in row order),
// so the results are bit-identical to the one-sample loops; only the loop nesting differs. A minibatch is processed as matrices
// (row s of acts[l] is sample s) with four samples per tile, so every weight is read once per four samples.

// The nonzero entries of each sample's input, found once per update. idx holds the column indices (ascending) of sample r in offs[r] ... offs[r + 1].
// With the WebAssembly kernel (mlpKernel.ts) they live in its memory, next to the values (f32, exact copies of obs) that the kernel reads instead of obs.
export class SparseRows {
  readonly kernel: MlpKernel | null;
  readonly pOffs: number = 0;
  readonly pIdx: number = 0;
  readonly pVals: number = 0;
  private readonly n: number;
  private readonly count: number;
  private offsV: Int32Array;
  private idxV: Uint16Array;

  constructor(obs: Float32Array, n: number, stride: number) {
    if (stride > 0xffff) throw new Error("stride too large");
    let count = 0;
    for (let k = 0; k < n * stride; k++) if (obs[k] !== 0) count++;
    this.n = n;
    this.count = count;
    let kernel = MlpKernel.create();
    let vals: Float32Array | null = null;
    if (kernel) {
      try {
        this.pOffs = kernel.alloc(4 * (n + 1));
        this.pIdx = kernel.alloc(2 * count);
        this.pVals = kernel.alloc(4 * count);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        kernel = null; // the memory is out of reach: this update runs the JS loops
      }
    }
    this.kernel = kernel;
    if (kernel) {
      this.offsV = new Int32Array(kernel.buffer, this.pOffs, n + 1);
      this.idxV = new Uint16Array(kernel.buffer, this.pIdx, count);
      vals = new Float32Array(kernel.buffer, this.pVals, count);
    } else {
      this.offsV = new Int32Array(n + 1);
      this.idxV = new Uint16Array(count);
    }
    const { offsV: offs, idxV: idx } = this;
    let at = 0;
    for (let r = 0; r < n; r++) {
      const base = r * stride;
      for (let i = 0; i < stride; i++) {
        const v = obs[base + i]!;
        if (v === 0) continue;
        if (vals) vals[at] = v;
        idx[at++] = i;
      }
      offs[r + 1] = at;
    }
  }

  get offs(): Int32Array {
    if (this.kernel && this.offsV.buffer !== this.kernel.buffer) this.offsV = new Int32Array(this.kernel.buffer, this.pOffs, this.n + 1);
    return this.offsV;
  }

  get idx(): Uint16Array {
    if (this.kernel && this.idxV.buffer !== this.kernel.buffer) this.idxV = new Uint16Array(this.kernel.buffer, this.pIdx, this.count);
    return this.idxV;
  }
}

export class MlpBatch {
  readonly sizes: readonly number[];
  readonly acts: Float64Array[]; // acts[l] (l >= 1): cap x sizes[l]; the last layer holds the pre-activation outputs, the first `used` of them computed
  readonly deltas: Float64Array[]; // deltas[l] (l >= 1): d(loss)/d(acts[l]) (pre-tanh for hidden layers); the caller fills the last
  private readonly used: number;
  private readonly rowId: Int32Array; // sample id of each row of the current minibatch
  private from: Int32Array; // its nonzero inputs in SparseRows.idx
  private to: Int32Array;
  private m = 0;
  private wt: Float64Array; // layer 0 gradient transposed: [input][output]
  private readonly cap: number;
  private readonly js: { acts: Float64Array[]; deltas: Float64Array[]; from: Int32Array; to: Int32Array; wt: Float64Array };
  // With the SparseRows' WebAssembly kernel the buffers above are views of its memory (the byte offsets in p), as are w0 and b0 (layer 0 weights transposed, biases),
  // gb (layer 0 bias gradient) and per dense layer l: wT[l], bT[l] (weights transposed, outputs padded to even, and biases), W[l] (weights) and G[l] (weight and bias gradient).
  private kernel: MlpKernel | null = null;
  private noKernel = false;
  private p = { acts: [] as number[], deltas: [] as number[], from: 0, to: 0, wt: 0, w0: 0, b0: 0, gb: 0, wT: [] as number[], bT: [] as number[], W: [] as number[], G: [] as number[] };
  private buf: ArrayBuffer | null = null; // the memory buffer the views are of
  private w0 = new Float64Array(0);
  private b0 = new Float64Array(0);
  private gb = new Float64Array(0);
  private v: { wT: Float64Array[]; bT: Float64Array[]; W: Float64Array[]; G: Float64Array[] } = { wT: [], bT: [], W: [], G: [] };

  constructor(sizes: readonly number[], used: number, cap: number) {
    this.sizes = sizes.slice();
    this.used = used;
    this.cap = cap;
    this.acts = sizes.map((n, l) => new Float64Array(l === 0 ? 0 : cap * n));
    this.deltas = sizes.map((n, l) => new Float64Array(l === 0 ? 0 : cap * n));
    this.rowId = new Int32Array(cap);
    this.from = new Int32Array(cap);
    this.to = new Int32Array(cap);
    this.wt = new Float64Array(sizes[0]! * sizes[1]!);
    this.js = { acts: this.acts.slice(), deltas: this.deltas.slice(), from: this.from, to: this.to, wt: this.wt };
  }

  get out(): Float64Array {
    this.views();
    return this.acts[this.sizes.length - 1]!;
  }

  get outDelta(): Float64Array {
    this.views();
    return this.deltas[this.sizes.length - 1]!;
  }

  // Moves the buffers into sp's kernel memory (or back to the JS ones) when sp has another kernel than the last forward's.
  private bind(sp: SparseRows): void {
    let k = sp.kernel;
    if (this.noKernel) k = null;
    if (k !== this.kernel) {
      this.kernel = k;
      this.buf = null;
      const { sizes, cap } = this;
      if (k) {
        try {
          const nIn = sizes[0]!;
          const nOut = sizes[1]!;
          const dense = (bytes: (l: number) => number): number[] => sizes.map((_, l) => (l === 0 || l + 1 >= sizes.length ? 0 : k.alloc(bytes(l))));
          this.p = {
            acts: sizes.map((n, l) => (l === 0 ? 0 : k.alloc(8 * cap * n))),
            deltas: sizes.map((n, l) => (l === 0 ? 0 : k.alloc(8 * cap * n))),
            from: k.alloc(4 * cap), to: k.alloc(4 * cap), wt: k.alloc(8 * nIn * nOut), w0: k.alloc(8 * nIn * nOut), b0: k.alloc(8 * nOut), gb: k.alloc(8 * nOut),
            wT: dense((l) => 8 * sizes[l]! * this.padded(l)), bT: dense((l) => 8 * this.padded(l)),
            W: dense((l) => 8 * sizes[l]! * sizes[l + 1]!), G: dense((l) => 8 * (sizes[l]! + 1) * sizes[l + 1]!),
          };
        } catch (e) {
          if (!(e instanceof RangeError)) throw e;
          this.noKernel = true; // out of kernel memory: the JS buffers from here on (same numbers)
          this.kernel = k; // not null, so the rebind below restores the JS buffers
          this.bind(sp);
          return;
        }
      } else {
        const { js } = this;
        for (let l = 1; l < sizes.length; l++) {
          this.acts[l] = js.acts[l]!;
          this.deltas[l] = js.deltas[l]!;
        }
        this.from = js.from;
        this.to = js.to;
        this.wt = js.wt;
      }
    }
    this.views();
  }

  // Makes the views again after the kernel memory grew (which detaches the old ones).
  private views(): void {
    const k = this.kernel;
    if (!k || this.buf === k.buffer) return;
    const b = (this.buf = k.buffer);
    const { sizes, cap, p } = this;
    const nIn = sizes[0]!;
    const nOut = sizes[1]!;
    for (let l = 1; l < sizes.length; l++) {
      this.acts[l] = new Float64Array(b, p.acts[l]!, cap * sizes[l]!);
      this.deltas[l] = new Float64Array(b, p.deltas[l]!, cap * sizes[l]!);
    }
    this.from = new Int32Array(b, p.from, cap);
    this.to = new Int32Array(b, p.to, cap);
    this.wt = new Float64Array(b, p.wt, nIn * nOut);
    this.w0 = new Float64Array(b, p.w0, nIn * nOut);
    this.b0 = new Float64Array(b, p.b0, nOut);
    this.gb = new Float64Array(b, p.gb, nOut);
    const v = (this.v = { wT: [] as Float64Array[], bT: [] as Float64Array[], W: [] as Float64Array[], G: [] as Float64Array[] });
    for (let l = 1; l + 1 < sizes.length; l++) {
      const cp = this.padded(l);
      v.wT[l] = new Float64Array(b, p.wT[l]!, sizes[l]! * cp);
      v.bT[l] = new Float64Array(b, p.bT[l]!, cp);
      v.W[l] = new Float64Array(b, p.W[l]!, sizes[l]! * sizes[l + 1]!);
      v.G[l] = new Float64Array(b, p.G[l]!, (sizes[l]! + 1) * sizes[l + 1]!);
    }
  }

  // The outputs dense layer l computes, rounded up to even (the kernel's lane pairs).
  private padded(l: number): number {
    const count = l + 2 < this.sizes.length ? this.sizes[l + 1]! : this.used;
    return (count + 1) & ~1;
  }

  // Forward of the samples order[start ... start + m); obs holds sample r at r * stride, whose first sizes[0] values are the net's input.
  forward(params: Float32Array | Float64Array, obs: Float32Array, stride: number, sp: SparseRows, order: ArrayLike<number>, start: number, m: number): void {
    const { sizes } = this;
    const nIn0 = sizes[0]!;
    this.m = m;
    this.bind(sp);
    const { offs, idx } = sp;
    const { from, to } = this;
    for (let s = 0; s < m; s++) {
      const r = order[start + s]!;
      this.rowId[s] = r;
      from[s] = offs[r]!;
      let e = offs[r + 1]!;
      if (e > from[s]! && idx[e - 1]! >= nIn0) e--; // the critic's extra time-left column is not the policy's input
      to[s] = e;
    }
    let at = this.first(params, obs, stride, sp);
    for (let l = 1; l + 1 < sizes.length; l++) at = this.dense(l, at, params);
  }

  // Layer 0 (sparse input): per sample, four outputs at a time over the nonzero inputs.
  private first(params: Float32Array | Float64Array, obs: Float32Array, stride: number, sp: SparseRows): number {
    const { sizes, used } = this;
    const idx = sp.idx;
    const nIn = sizes[0]!;
    const nOut = sizes[1]!;
    const dst = this.acts[1]!;
    const bias = nIn * nOut;
    const hidden = sizes.length > 2;
    const count = hidden ? nOut : used;
    const kern = this.kernel;
    if (kern) {
      const { w0, b0, p } = this;
      for (let j = 0; j < count; j++) {
        b0[j] = params[bias + j]!;
        const r = j * nIn;
        for (let i = 0; i < nIn; i++) w0[i * nOut + j] = params[r + i]!;
      }
      kern.x.first(nOut, count, hidden ? 1 : 0, p.w0, p.b0, sp.pIdx, sp.pVals, p.from, p.to, p.acts[1]!, this.m);
      return bias + nOut;
    }
    for (let s = 0; s < this.m; s++) {
      const base = this.rowId[s]! * stride;
      const k0 = this.from[s]!;
      const k1 = this.to[s]!;
      const o = s * nOut;
      let j = 0;
      for (; j + 4 <= count; j += 4) {
        let s0 = params[bias + j]!;
        let s1 = params[bias + j + 1]!;
        let s2 = params[bias + j + 2]!;
        let s3 = params[bias + j + 3]!;
        const r0 = j * nIn;
        const r1 = r0 + nIn;
        const r2 = r1 + nIn;
        const r3 = r2 + nIn;
        for (let k = k0; k < k1; k++) {
          const i = idx[k]!;
          const v = obs[base + i]!;
          s0 += params[r0 + i]! * v;
          s1 += params[r1 + i]! * v;
          s2 += params[r2 + i]! * v;
          s3 += params[r3 + i]! * v;
        }
        if (hidden) {
          dst[o + j] = fastTanh(s0);
          dst[o + j + 1] = fastTanh(s1);
          dst[o + j + 2] = fastTanh(s2);
          dst[o + j + 3] = fastTanh(s3);
        } else {
          dst[o + j] = s0;
          dst[o + j + 1] = s1;
          dst[o + j + 2] = s2;
          dst[o + j + 3] = s3;
        }
      }
      for (; j < count; j++) {
        let sum = params[bias + j]!;
        for (let k = k0; k < k1; k++) sum += params[j * nIn + idx[k]!]! * obs[base + idx[k]!]!;
        dst[o + j] = hidden ? fastTanh(sum) : sum;
      }
    }
    return bias + nOut;
  }

  // Dense layer l >= 1 with weights at `at`: four samples by two outputs per tile.
  private dense(l: number, at: number, params: Float32Array | Float64Array): number {
    const { sizes, used } = this;
    const nIn = sizes[l]!;
    const nOut = sizes[l + 1]!;
    const src = this.acts[l]!;
    const dst = this.acts[l + 1]!;
    const bias = at + nIn * nOut;
    const hidden = l + 2 < sizes.length;
    const count = hidden ? nOut : used;
    const m = this.m;
    const kern = this.kernel;
    if (kern) {
      const wT = this.v.wT[l]!;
      const bT = this.v.bT[l]!;
      const cp = this.padded(l);
      for (let j = 0; j < count; j++) {
        bT[j] = params[bias + j]!;
        const r = at + j * nIn;
        for (let i = 0; i < nIn; i++) wT[i * cp + j] = params[r + i]!;
      }
      kern.x.dense(nIn, nOut, count, hidden ? 1 : 0, this.p.wT[l]!, this.p.bT[l]!, this.p.acts[l]!, this.p.acts[l + 1]!, m);
      return bias + nOut;
    }
    let s = 0;
    for (; s + 4 <= m; s += 4) {
      const x0 = s * nIn;
      const x1 = x0 + nIn;
      const x2 = x1 + nIn;
      const x3 = x2 + nIn;
      const o0 = s * nOut;
      const o1 = o0 + nOut;
      const o2 = o1 + nOut;
      const o3 = o2 + nOut;
      let j = 0;
      for (; j + 2 <= count; j += 2) {
        const q0 = params[bias + j]!;
        const q1 = params[bias + j + 1]!;
        let a0 = q0;
        let a1 = q1;
        let b0 = q0;
        let b1 = q1;
        let c0 = q0;
        let c1 = q1;
        let d0 = q0;
        let d1 = q1;
        const r0 = at + j * nIn;
        const r1 = r0 + nIn;
        for (let i = 0; i < nIn; i++) {
          const p0 = params[r0 + i]!;
          const p1 = params[r1 + i]!;
          const u = src[x0 + i]!;
          const v = src[x1 + i]!;
          const w = src[x2 + i]!;
          const z = src[x3 + i]!;
          a0 += p0 * u;
          a1 += p1 * u;
          b0 += p0 * v;
          b1 += p1 * v;
          c0 += p0 * w;
          c1 += p1 * w;
          d0 += p0 * z;
          d1 += p1 * z;
        }
        if (hidden) {
          dst[o0 + j] = fastTanh(a0);
          dst[o0 + j + 1] = fastTanh(a1);
          dst[o1 + j] = fastTanh(b0);
          dst[o1 + j + 1] = fastTanh(b1);
          dst[o2 + j] = fastTanh(c0);
          dst[o2 + j + 1] = fastTanh(c1);
          dst[o3 + j] = fastTanh(d0);
          dst[o3 + j + 1] = fastTanh(d1);
        } else {
          dst[o0 + j] = a0;
          dst[o0 + j + 1] = a1;
          dst[o1 + j] = b0;
          dst[o1 + j + 1] = b1;
          dst[o2 + j] = c0;
          dst[o2 + j + 1] = c1;
          dst[o3 + j] = d0;
          dst[o3 + j + 1] = d1;
        }
      }
      for (; j < count; j++) {
        const q = params[bias + j]!;
        let a = q;
        let b = q;
        let c = q;
        let d = q;
        const r0 = at + j * nIn;
        for (let i = 0; i < nIn; i++) {
          const p = params[r0 + i]!;
          a += p * src[x0 + i]!;
          b += p * src[x1 + i]!;
          c += p * src[x2 + i]!;
          d += p * src[x3 + i]!;
        }
        dst[o0 + j] = hidden ? fastTanh(a) : a;
        dst[o1 + j] = hidden ? fastTanh(b) : b;
        dst[o2 + j] = hidden ? fastTanh(c) : c;
        dst[o3 + j] = hidden ? fastTanh(d) : d;
      }
    }
    for (; s < m; s++) {
      const x0 = s * nIn;
      const o0 = s * nOut;
      for (let j = 0; j < count; j++) {
        let a = params[bias + j]!;
        const r0 = at + j * nIn;
        for (let i = 0; i < nIn; i++) a += params[r0 + i]! * src[x0 + i]!;
        dst[o0 + j] = hidden ? fastTanh(a) : a;
      }
    }
    return bias + nOut;
  }

  // Adds d(loss)/d(params) of the minibatch's samples, in sample order, to grad; outDelta holds d(loss)/d(outputs) of the last forward (rows of sizes[last], the first `used` read).
  backward(params: Float32Array | Float64Array, obs: Float32Array, stride: number, sp: SparseRows, grad: Float64Array): void {
    const { sizes } = this;
    const L = sizes.length - 1;
    this.bind(sp);
    let end = grad.length;
    for (let l = L - 1; l >= 1; l--) {
      const bias = end - sizes[l + 1]!;
      end = bias - sizes[l]! * sizes[l + 1]!;
      this.backDense(l, end, bias, params, grad);
    }
    const bias = end - sizes[1]!;
    this.backFirst(bias - sizes[0]! * sizes[1]!, bias, obs, stride, sp, grad);
  }

  // Layer 0 gradient: the entries are held transposed while the samples add in, so each nonzero input updates a contiguous run.
  private backFirst(at: number, bias: number, obs: Float32Array, stride: number, sp: SparseRows, grad: Float64Array): void {
    const { wt } = this;
    const nIn = this.sizes[0]!;
    const nOut = this.sizes[1]!;
    const rows = this.sizes.length > 2 ? nOut : this.used;
    const d = this.deltas[1]!;
    const idx = sp.idx;
    for (let j = 0; j < rows; j++) for (let i = 0; i < nIn; i++) wt[i * nOut + j] = grad[at + j * nIn + i]!;
    const kern = this.kernel;
    if (kern) {
      const { gb, p } = this;
      for (let j = 0; j < rows; j++) gb[j] = grad[bias + j]!;
      kern.x.backFirst(nOut, rows, p.wt, p.gb, p.deltas[1]!, sp.pIdx, sp.pVals, p.from, p.to, this.m);
      for (let j = 0; j < rows; j++) grad[bias + j] = gb[j]!;
    } else for (let s = 0; s < this.m; s++) {
      const base = this.rowId[s]! * stride;
      const k1 = this.to[s]!;
      const o = s * nOut;
      for (let j = 0; j < rows; j++) grad[bias + j] += d[o + j]!;
      for (let k = this.from[s]!; k < k1; k++) {
        const i = idx[k]!;
        const v = obs[base + i]!;
        const w = i * nOut;
        for (let j = 0; j < rows; j++) wt[w + j] += d[o + j]! * v;
      }
    }
    for (let j = 0; j < rows; j++) for (let i = 0; i < nIn; i++) grad[at + j * nIn + i] = wt[i * nOut + j]!;
  }

  // Backward of dense layer l >= 1: its weights start at `at`, its biases at `bias`; fills deltas[l] (times tanh') for the layer below.
  private backDense(l: number, at: number, bias: number, params: Float32Array | Float64Array, grad: Float64Array): void {
    const { sizes, used } = this;
    const nIn = sizes[l]!;
    const nOut = sizes[l + 1]!;
    const rows = l + 2 < sizes.length ? nOut : used;
    const d = this.deltas[l + 1]!;
    const x = this.acts[l]!;
    const back = this.deltas[l]!;
    const m = this.m;
    const kern = this.kernel;
    if (kern) {
      const W = this.v.W[l]!;
      const G = this.v.G[l]!;
      const n = nIn * nOut;
      for (let k = 0; k < n; k++) W[k] = params[at + k]!;
      for (let k = 0; k < n + nOut; k++) G[k] = grad[at + k]!; // weights then biases (bias === at + n)
      kern.x.backDense(nIn, nOut, rows, this.p.W[l]!, this.p.G[l]!, this.p.G[l]! + 8 * n, this.p.deltas[l + 1]!, this.p.acts[l]!, this.p.deltas[l]!, m);
      for (let k = 0; k < n + nOut; k++) grad[at + k] = G[k]!;
      return;
    }
    back.fill(0, 0, m * nIn);
    let s = 0;
    for (; s + 4 <= m; s += 4) {
      const x0 = s * nIn;
      const x1 = x0 + nIn;
      const x2 = x1 + nIn;
      const x3 = x2 + nIn;
      const d0 = s * nOut;
      const d1 = d0 + nOut;
      const d2 = d1 + nOut;
      const d3 = d2 + nOut;
      let j = 0;
      for (; j + 2 <= rows; j += 2) {
        const a0 = d[d0 + j]!;
        const a1 = d[d0 + j + 1]!;
        const b0 = d[d1 + j]!;
        const b1 = d[d1 + j + 1]!;
        const c0 = d[d2 + j]!;
        const c1 = d[d2 + j + 1]!;
        const e0 = d[d3 + j]!;
        const e1 = d[d3 + j + 1]!;
        grad[bias + j] += a0;
        grad[bias + j] += b0;
        grad[bias + j] += c0;
        grad[bias + j] += e0;
        grad[bias + j + 1] += a1;
        grad[bias + j + 1] += b1;
        grad[bias + j + 1] += c1;
        grad[bias + j + 1] += e1;
        const r0 = at + j * nIn;
        const r1 = r0 + nIn;
        for (let i = 0; i < nIn; i++) {
          const u = x[x0 + i]!;
          const v = x[x1 + i]!;
          const w = x[x2 + i]!;
          const z = x[x3 + i]!;
          const p0 = params[r0 + i]!;
          const p1 = params[r1 + i]!;
          grad[r0 + i] = grad[r0 + i]! + a0 * u + b0 * v + c0 * w + e0 * z;
          grad[r1 + i] = grad[r1 + i]! + a1 * u + b1 * v + c1 * w + e1 * z;
          back[x0 + i] = back[x0 + i]! + a0 * p0 + a1 * p1;
          back[x1 + i] = back[x1 + i]! + b0 * p0 + b1 * p1;
          back[x2 + i] = back[x2 + i]! + c0 * p0 + c1 * p1;
          back[x3 + i] = back[x3 + i]! + e0 * p0 + e1 * p1;
        }
      }
      for (; j < rows; j++) {
        const a0 = d[d0 + j]!;
        const b0 = d[d1 + j]!;
        const c0 = d[d2 + j]!;
        const e0 = d[d3 + j]!;
        grad[bias + j] += a0;
        grad[bias + j] += b0;
        grad[bias + j] += c0;
        grad[bias + j] += e0;
        const r0 = at + j * nIn;
        for (let i = 0; i < nIn; i++) {
          const p0 = params[r0 + i]!;
          grad[r0 + i] = grad[r0 + i]! + a0 * x[x0 + i]! + b0 * x[x1 + i]! + c0 * x[x2 + i]! + e0 * x[x3 + i]!;
          back[x0 + i] = back[x0 + i]! + a0 * p0;
          back[x1 + i] = back[x1 + i]! + b0 * p0;
          back[x2 + i] = back[x2 + i]! + c0 * p0;
          back[x3 + i] = back[x3 + i]! + e0 * p0;
        }
      }
    }
    for (; s < m; s++) {
      const x0 = s * nIn;
      for (let j = 0; j < rows; j++) {
        const a0 = d[s * nOut + j]!;
        grad[bias + j] += a0;
        const r0 = at + j * nIn;
        for (let i = 0; i < nIn; i++) {
          grad[r0 + i] += a0 * x[x0 + i]!;
          back[x0 + i] = back[x0 + i]! + a0 * params[r0 + i]!;
        }
      }
    }
    for (let k = 0; k < m * nIn; k++) back[k] *= 1 - x[k]! * x[k]!; // tanh'
  }
}

// Forward of fixed weights (a rollout's policy or critic) on up to cap inputs per run, in the WebAssembly kernel: the weights are packed once,
// and each run pushes the added rows through layer 0 (sparse) and the dense layers. Same numbers as Mlp.forward on each row (the kernel's sums
// are the JS ones). create gives null without the kernel; the caller keeps Mlp then.
export class MlpForward {
  readonly out: Float64Array; // row r's outputs at r * outStride after a run (the first `used` of them)
  readonly outStride: number;
  private readonly sizes: readonly number[];
  private readonly k: MlpKernel;
  private readonly x: MlpExports;
  private readonly idx: Uint16Array;
  private readonly vals: Float32Array;
  private readonly to: Int32Array; // row r's nonzeros are idx[r * nIn ... to[r]); from holds the row starts
  private readonly p: { idx: number; vals: number; from: number; to: number; w0: number; b0: number; wT: number[]; bT: number[]; acts: number[] };
  private readonly used: number;
  private readonly cap: number;
  private m = 0;

  private constructor(k: MlpKernel, sizes: readonly number[], used: number, params: Float32Array | Float64Array, cap: number) {
    this.sizes = sizes.slice();
    this.used = used;
    this.cap = cap;
    const L = sizes.length - 1;
    const nIn = sizes[0]!;
    const count = (l: number): number => (l + 1 < L ? sizes[l + 1]! : used);
    const padded = (l: number): number => (count(l) + 1) & ~1;
    const p = {
      idx: k.alloc(2 * cap * nIn), vals: k.alloc(4 * cap * nIn), from: k.alloc(4 * cap), to: k.alloc(4 * cap), w0: k.alloc(8 * nIn * sizes[1]!), b0: k.alloc(8 * sizes[1]!),
      wT: sizes.map((n, l) => (l > 0 && l < L ? k.alloc(8 * n * padded(l)) : 0)), bT: sizes.map((_, l) => (l > 0 && l < L ? k.alloc(8 * padded(l)) : 0)),
      acts: sizes.map((n, l) => (l > 0 ? k.alloc(8 * cap * n) : 0)),
    };
    const b = k.buffer; // no alloc after this point, so the views stay attached
    this.k = k;
    this.x = k.x;
    this.p = p;
    this.idx = new Uint16Array(b, p.idx, cap * nIn);
    this.vals = new Float32Array(b, p.vals, cap * nIn);
    this.to = new Int32Array(b, p.to, cap);
    const from = new Int32Array(b, p.from, cap);
    for (let r = 0; r < cap; r++) from[r] = r * nIn;
    this.out = new Float64Array(b, p.acts[L]!, cap * sizes[L]!);
    this.outStride = sizes[L]!;
    const w0 = new Float64Array(b, p.w0, nIn * sizes[1]!);
    const b0 = new Float64Array(b, p.b0, sizes[1]!);
    for (let j = 0; j < count(0); j++) {
      b0[j] = params[nIn * sizes[1]! + j]!;
      for (let i = 0; i < nIn; i++) w0[i * sizes[1]! + j] = params[j * nIn + i]!;
    }
    let at = nIn * sizes[1]! + sizes[1]!;
    for (let l = 1; l < L; l++) {
      const n = sizes[l]!;
      const cp = padded(l);
      const wT = new Float64Array(b, p.wT[l]!, n * cp);
      const bT = new Float64Array(b, p.bT[l]!, cp);
      const bias = at + n * sizes[l + 1]!;
      for (let j = 0; j < count(l); j++) {
        bT[j] = params[bias + j]!;
        for (let i = 0; i < n; i++) wT[i * cp + j] = params[at + j * n + i]!;
      }
      at = bias + sizes[l + 1]!;
    }
  }

  // Kernels given back by release, reused by the next create (every rollout would otherwise make two new instances).
  private static spare: MlpKernel[] = [];

  static create(sizes: readonly number[], used: number, params: Float32Array | Float64Array, cap: number): MlpForward | null {
    const k = wasmAvailable() ? (MlpForward.spare.pop() ?? MlpKernel.create()) : null;
    if (!k) return null;
    k.reset();
    try {
      return new MlpForward(k, sizes, used, params, cap);
    } catch {
      return null; // out of kernel memory: the caller's JS forward (same numbers)
    }
  }

  // Gives the kernel back for the next create; this forward must not be used after.
  release(): void {
    if (MlpForward.spare.length < 8) MlpForward.spare.push(this.k);
  }

  // Queues input[offset ... offset + sizes[0]) (its nonzeros, as Mlp.forward's layer 0 reads them) as the next row and returns the row.
  add(input: Float32Array, offset: number): number {
    const r = this.m;
    if (r >= this.cap) throw new RangeError("MlpForward is full");
    this.m = r + 1;
    const { idx, vals } = this;
    const nIn = this.sizes[0]!;
    let e = r * nIn;
    for (let i = 0; i < nIn; i++) {
      const v = input[offset + i]!;
      if (v !== 0) {
        idx[e] = i;
        vals[e++] = v;
      }
    }
    this.to[r] = e;
    return r;
  }

  // The forward of every row added since the last run; outputs in out.
  run(): void {
    const { sizes, x, p, m } = this;
    const L = sizes.length - 1;
    x.first(sizes[1]!, L > 1 ? sizes[1]! : this.used, L > 1 ? 1 : 0, p.w0, p.b0, p.idx, p.vals, p.from, p.to, p.acts[1]!, m);
    for (let l = 1; l < L; l++) x.dense(sizes[l]!, sizes[l + 1]!, l + 1 < L ? sizes[l + 1]! : this.used, l + 1 < L ? 1 : 0, p.wT[l]!, p.bT[l]!, p.acts[l]!, p.acts[l + 1]!, m);
    this.m = 0;
  }
}
