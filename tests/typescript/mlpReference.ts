import type { Mlp } from "../../src/typescript/src/sim/rl/mlp.ts";

// Backpropagation of one sample in plain loops, the reference for MlpBatch: adds d(loss)/d(params) to grad, given d(loss)/d(outputs) of net's last forward.
export function backward(net: Mlp, params: ArrayLike<number>, dOut: ArrayLike<number>, grad: Float64Array): void {
  const { sizes, acts } = net;
  let d = Array.from(dOut);
  let end = grad.length;
  for (let l = sizes.length - 2; l >= 0; l--) {
    const nIn = sizes[l]!;
    const nOut = sizes[l + 1]!;
    const bias = end - nOut;
    const at = bias - nIn * nOut;
    const src = acts[l]!;
    const back = new Array<number>(nIn).fill(0);
    for (let j = 0; j < nOut; j++) {
      grad[bias + j] += d[j]!;
      for (let i = 0; i < nIn; i++) {
        grad[at + j * nIn + i] += d[j]! * src[i]!;
        back[i] += d[j]! * params[at + j * nIn + i]!;
      }
    }
    d = back.map((b, i) => b * (1 - src[i]! * src[i]!)); // tanh'
    end = at;
  }
}
