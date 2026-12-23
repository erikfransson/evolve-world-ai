import type { Rng } from "../types.ts";
import { assertFinite } from "./resume.ts";

// What the policy's and the critic's half of a PPO update share: the optimiser, the gradient cut and the sample order.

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

export const MAX_GRAD_NORM = 0.5;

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

export function shuffle(a: Int32Array, rng: Rng): void {
  for (let i = a.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
}
