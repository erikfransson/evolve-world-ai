import { fastTanh } from "../brain.ts";

// An MLP in the brain's genome layout (per layer weights [out][in], then biases), tanh on hidden layers, linear outputs.
// acts[l] holds layer l's values from the last forward (acts[0] the input, the last the pre-activation outputs).
export class Mlp {
  readonly sizes: readonly number[];
  readonly acts: Float64Array[];
  private readonly active: Int32Array; // nonzero inputs of the last forward (mostly one-hot ray flags), the first layer skips the rest
  private nActive = 0;
  private readonly used: number; // outputs computed; the policy needs only turn and thrust, not the memory targets

  constructor(sizes: readonly number[], used = sizes[sizes.length - 1]!) {
    this.sizes = sizes.slice();
    this.used = used;
    this.acts = sizes.map((n) => new Float64Array(n));
    this.active = new Int32Array(sizes[0]!);
  }

  // The input is read from input[offset ...], so samples can sit side by side in one array.
  forward(params: Float32Array | Float64Array, input: Float32Array | Float64Array, offset = 0): Float64Array {
    this.load(input, offset);
    let at = 0;
    for (let l = 0; l + 1 < this.sizes.length; l++) at = this.layer(l, at, params);
    return this.acts[this.sizes.length - 1]!;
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
}
