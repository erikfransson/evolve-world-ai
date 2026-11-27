import { genomeLength, layerSizes } from "../brain.ts";
import type { EngineConfig } from "../config.ts";
import { createRng, deriveSeed } from "../rng.ts";
import type { Learner } from "./env.ts";

// A learner whose every hidden layer has n units, with the same outputs as before (function-preserving): a new unit gets incoming weights
// rng.normal() / sqrt(fanIn) as in randomGenome (biases 0) and zero outgoing weights, so it adds nothing until training moves them.
// Layers already n or wider are kept. The memory units are inputs and outputs, not hidden, so they are untouched.
export function widenLearner(l: Learner, n: number, config: EngineConfig, seed: number): Learner {
  if (!Number.isInteger(n) || n < 1) throw new Error("--widen must be a positive integer");
  const old = layerSizes(config, l.plan);
  if (l.genome.length !== genomeLength(old)) throw new Error("the learner's genome does not fit its plan");
  const plan = { ...l.plan, hiddenLayers: l.plan.hiddenLayers.map((h) => Math.max(h, n)) };
  const sizes = layerSizes(config, plan);
  const rng = createRng(deriveSeed(seed, 0x91de));
  const genome = new Float32Array(genomeLength(sizes));
  let from = 0;
  let to = 0;
  for (let k = 0; k + 1 < sizes.length; k++) {
    const [oi, oo, ni, no] = [old[k]!, old[k + 1]!, sizes[k]!, sizes[k + 1]!];
    const scale = 1 / Math.sqrt(ni);
    for (let r = 0; r < no; r++) {
      for (let c = 0; c < ni; c++) {
        // old weight where both ends are old units; zero where the input is a new unit (its outgoing weight); else a fresh incoming weight
        genome[to + r * ni + c] = r < oo && c < oi ? l.genome[from + r * oi + c]! : c >= oi ? 0 : rng.normal() * scale;
      }
    }
    for (let r = 0; r < oo; r++) genome[to + no * ni + r] = l.genome[from + oo * oi + r]!;
    from += oo * oi + oo;
    to += no * ni + no;
  }
  return { plan, genome };
}
