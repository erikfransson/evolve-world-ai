import { genomeLength, layerSizes } from "../brain.ts";
import type { EngineConfig } from "../config.ts";
import { rayAngleOffsets, rayFeatureCount } from "../sensors.ts";
import type { Learner } from "./env.ts";

const ANGLE_TOL = 1e-6; // the engine stores ray angles as float32

// Index of the new ray that sits at old ray 0's angle, or an error text when the old rays cannot all keep their exact angles in the new fan.
function rayShift(old: Learner["plan"], next: Learner["plan"]): number | string {
  const a = rayAngleOffsets(old);
  const b = rayAngleOffsets(next);
  if (b.length < a.length) return `cannot shrink ${a.length} rays to ${b.length}`;
  const step = b.length > 1 ? b[1]! - b[0]! : 0;
  const k = a.length === 1 || step === 0 ? Math.round((b.length - 1) / 2) : Math.round((a[0]! - b[0]!) / step);
  if (k < 0 || k + a.length > b.length) return `the old fan (${a.length} rays over ${old.raySpread} rad) does not fit inside ${b.length} rays over ${next.raySpread} rad`;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[k + i]!) > ANGLE_TOL) return `old ray ${i} (${a[i]!.toFixed(6)} rad) has no new ray at that angle: use ${a.length === 1 ? "an odd count" : `spread ${((old.raySpread * (next.rayCount - 1)) / (old.rayCount - 1)).toFixed(6)} for ${next.rayCount} rays (and an even count of added rays)`}`;
  return k;
}

// A learner that sees with `rays` rays over `spread` rad (and `length`, default the old one) and acts as the old one when the length is
// unchanged: every old ray keeps its exact angle as ray k + i of the new fan, and each new ray has zero input weights in every first-layer
// neuron, so it adds nothing until training moves them. Extras and memory inputs shift behind the rays; later layers are copied.
// Throws when the old angles cannot all be kept (the new fan must be centred, with the old step and an integer number of new rays on each side).
export function growSight(l: Learner, rays: number, spread: number, config: EngineConfig, length?: number): Learner {
  if (!Number.isInteger(rays) || rays < 1) throw new Error("--rays must be a positive integer");
  if (!Number.isFinite(spread) || spread <= 0 || spread > 2 * Math.PI) throw new Error("--ray-spread must be in (0, 2 pi] rad");
  if (length !== undefined && !(Number.isFinite(length) && length > 0)) throw new Error("--ray-length must be positive");
  const old = layerSizes(config, l.plan);
  if (l.genome.length !== genomeLength(old)) throw new Error("the learner's genome does not fit its plan");
  const plan = { ...l.plan, rayCount: rays, raySpread: spread, rayLength: length ?? l.plan.rayLength };
  const k = rayShift(l.plan, plan);
  if (typeof k === "string") throw new Error(`--rays ${rays} --ray-spread ${spread}: ${k}`);
  const sizes = layerSizes(config, plan);
  const stride = rayFeatureCount(config);
  const rayInputs = l.plan.rayCount * stride;
  const genome = new Float32Array(genomeLength(sizes));
  const [oi, ni, rows] = [old[0]!, sizes[0]!, sizes[1]!];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < oi; c++) genome[r * ni + (c < rayInputs ? c + k * stride : c - rayInputs + rays * stride)] = l.genome[r * oi + c]!;
  }
  genome.set(l.genome.subarray(rows * oi), rows * ni); // biases of layer 0 and every later layer, unchanged
  return { plan, genome };
}
