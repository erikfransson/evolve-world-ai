import type { Brain } from "../../../sim/brain.ts";
import { inputLayout, OUTPUT_SIZE } from "../../../sim/sensors.ts";
import type { Life } from "./life.ts";

// The brain as a root system: inputs in a row under the body, one row per layer below them, turn, thrust and the memory targets at the bottom.
// Each neuron shows its strongest incoming connections. Places are shares: x from -0.5 to 0.5 of the width, y in layers from 0.
export interface Roots {
  xs: Float32Array[]; // per layer
  layer: Uint8Array; // per connection: the layer it leaves from, its two ends, its weight, and how strong that is within its layer (0 to 1)
  from: Uint16Array;
  to: Uint16Array;
  weight: Float32Array;
  rel: Float32Array;
  rayX: Float32Array; // the middle of each ray's inputs
}

const PER_NEURON = [6, 5]; // connections shown per neuron: from the inputs, from any later layer
const WIDTHS = [1, 0.86, 0.7, 0.62, 0.56]; // of the input row and the hidden layers

// Row places with a wider step between groups.
function inputRow(rays: number, features: number, rest: number): Float32Array {
  const gap = 2.2;
  const xs: number[] = [];
  let x = 0;
  for (let i = 0; i < rays * features + rest; i++) {
    if (i > 0) x += i <= rays * features && i % features === 0 ? gap : 1;
    xs.push(x);
  }
  return Float32Array.from(xs, (v) => v / x - 0.5);
}

export function growRoots(life: Life): Roots {
  const brain: Brain = life.subject.creature.brain;
  const { sizes } = brain;
  const layout = inputLayout(life.eco.config, life.founder.plan);
  const layers = sizes.length - 1;
  const xs = [inputRow(layout.rays, layout.rayFeatures, sizes[0]! - layout.rays * layout.rayFeatures)];
  const layer: number[] = [], from: number[] = [], to: number[] = [], weight: number[] = [], rel: number[] = [];
  for (let l = 0; l < layers; l++) {
    const nIn = sizes[l]!;
    const nOut = sizes[l + 1]!;
    const w = brain.weights[l]!;
    const src = xs[l]!;
    const keep = PER_NEURON[Math.min(l, 1)]!;
    const last = l === layers - 1;
    const first = from.length;
    let peak = 0;
    const pull = new Float32Array(nOut); // where a neuron's connections come from, on average
    for (let j = 0; j < nOut; j++) {
      const top = Array.from({ length: nIn }, (_, i) => i).sort((a, b) => Math.abs(w[j * nIn + b]!) - Math.abs(w[j * nIn + a]!)).slice(0, keep);
      let sum = 0;
      for (const i of top) {
        const v = w[j * nIn + i]!;
        layer.push(l); from.push(i); to.push(j); weight.push(v);
        peak = Math.max(peak, Math.abs(v));
        sum += Math.abs(v);
        pull[j]! += Math.abs(v) * src[i]!;
      }
      pull[j]! /= sum || 1;
    }
    for (let k = first; k < from.length; k++) rel.push(Math.abs(weight[k]!) / (peak || 1));
    // Hidden neurons stand in the order of that average, which untangles the lines. The outputs keep theirs: turn, thrust, memory.
    const order = Array.from({ length: nOut }, (_, j) => j);
    if (!last) order.sort((a, b) => pull[a]! - pull[b]!);
    const x = new Float32Array(nOut);
    if (last) {
      const memory = nOut - OUTPUT_SIZE;
      x[0] = -0.3;
      x[1] = -0.1;
      for (let m = 0; m < memory; m++) x[OUTPUT_SIZE + m] = 0.1 + (memory > 1 ? (Math.min(0.24, 0.05 * (memory - 1)) * m) / (memory - 1) : 0);
    } else order.forEach((j, at) => (x[j] = (nOut > 1 ? at / (nOut - 1) - 0.5 : 0) * WIDTHS[Math.min(l + 1, WIDTHS.length - 1)]!));
    xs.push(x);
  }
  const f = layout.rayFeatures;
  const rayX = Float32Array.from({ length: layout.rays }, (_, r) => (xs[0]![r * f]! + xs[0]![r * f + f - 1]!) / 2);
  return { xs, layer: Uint8Array.from(layer), from: Uint16Array.from(from), to: Uint16Array.from(to), weight: Float32Array.from(weight), rel: Float32Array.from(rel), rayX };
}
