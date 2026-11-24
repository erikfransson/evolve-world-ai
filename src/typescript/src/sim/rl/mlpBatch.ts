import { fastTanh } from "../brain.ts";

// Batched forward and backward of an MLP in the brain's genome layout, for the PPO update (WP11).
// Every sum adds in the same order as Mlp.forward and Mlp.backward (inputs in index order, gradient entries in sample order, delta sums in row order),
// so the results are bit-identical to the one-sample loops; only the loop nesting differs. A minibatch is processed as matrices
// (row s of acts[l] is sample s) with four samples per tile, so every weight is read once per four samples.

// The nonzero entries of each sample's input, found once per update. idx holds the column indices (ascending) of sample r in offs[r] ... offs[r + 1].
export class SparseRows {
  readonly offs: Int32Array;
  readonly idx: Uint16Array;
  readonly val: Float64Array; // obs value of each entry (exact), so the layer-0 loops skip the scattered obs read

  constructor(obs: Float32Array, n: number, stride: number) {
    if (stride > 0xffff) throw new Error("stride too large");
    this.offs = new Int32Array(n + 1);
    let count = 0;
    for (let k = 0; k < n * stride; k++) if (obs[k] !== 0) count++;
    this.idx = new Uint16Array(count);
    this.val = new Float64Array(count);
    let at = 0;
    for (let r = 0; r < n; r++) {
      const base = r * stride;
      for (let i = 0; i < stride; i++) {
        const v = obs[base + i]!;
        if (v !== 0) {
          this.val[at] = v;
          this.idx[at++] = i;
        }
      }
      this.offs[r + 1] = at;
    }
  }
}

export class MlpBatch {
  readonly sizes: readonly number[];
  readonly acts: Float64Array[]; // acts[l] (l >= 1): cap x sizes[l]; the last layer holds the pre-activation outputs, the first `used` of them computed
  readonly deltas: Float64Array[]; // deltas[l] (l >= 1): d(loss)/d(acts[l]) (pre-tanh for hidden layers); the caller fills the last
  private readonly used: number;
  private readonly rowId: Int32Array; // sample id of each row of the current minibatch
  private readonly from: Int32Array; // its nonzero inputs in SparseRows.idx
  private readonly to: Int32Array;
  private m = 0;
  private readonly wt: Float64Array; // layer 0 gradient transposed: [input][output]

  constructor(sizes: readonly number[], used: number, cap: number) {
    this.sizes = sizes.slice();
    this.used = used;
    this.acts = sizes.map((n, l) => new Float64Array(l === 0 ? 0 : cap * n));
    this.deltas = sizes.map((n, l) => new Float64Array(l === 0 ? 0 : cap * n));
    this.rowId = new Int32Array(cap);
    this.from = new Int32Array(cap);
    this.to = new Int32Array(cap);
    this.wt = new Float64Array(sizes[0]! * sizes[1]!);
  }

  get out(): Float64Array {
    return this.acts[this.sizes.length - 1]!;
  }

  get outDelta(): Float64Array {
    return this.deltas[this.sizes.length - 1]!;
  }

  // Forward of the samples order[start ... start + m); obs holds sample r at r * stride, whose first sizes[0] values are the net's input.
  forward(params: Float32Array | Float64Array, obs: Float32Array, stride: number, sp: SparseRows, order: ArrayLike<number>, start: number, m: number): void {
    const { sizes } = this;
    const nIn0 = sizes[0]!;
    this.m = m;
    for (let s = 0; s < m; s++) {
      const r = order[start + s]!;
      this.rowId[s] = r;
      this.from[s] = sp.offs[r]!;
      let e = sp.offs[r + 1]!;
      if (e > this.from[s]! && sp.idx[e - 1]! >= nIn0) e--; // the critic's extra time-left column is not the policy's input
      this.to[s] = e;
    }
    let at = this.first(params, obs, stride, sp);
    for (let l = 1; l + 1 < sizes.length; l++) at = this.dense(l, at, params);
  }

  // Layer 0 (sparse input): per sample, four outputs at a time over the nonzero inputs.
  private first(params: Float32Array | Float64Array, obs: Float32Array, stride: number, sp: SparseRows): number {
    const { sizes, used } = this;
    const idx = sp.idx;
    const val = sp.val;
    const nIn = sizes[0]!;
    const nOut = sizes[1]!;
    const dst = this.acts[1]!;
    const bias = nIn * nOut;
    const hidden = sizes.length > 2;
    const count = hidden ? nOut : used;
    for (let s = 0; s < this.m; s++) {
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
          const v = val[k]!;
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
        for (let k = k0; k < k1; k++) sum += params[j * nIn + idx[k]!]! * val[k]!;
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
    const val = sp.val;
    for (let j = 0; j < rows; j++) for (let i = 0; i < nIn; i++) wt[i * nOut + j] = grad[at + j * nIn + i]!;
    for (let s = 0; s < this.m; s++) {
      const k1 = this.to[s]!;
      const o = s * nOut;
      for (let j = 0; j < rows; j++) grad[bias + j] += d[o + j]!;
      for (let k = this.from[s]!; k < k1; k++) {
        const i = idx[k]!;
        const v = val[k]!;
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
