import { genomeLength, randomGenome } from "../../sim/brain.ts";
import { createRng } from "../../sim/rng.ts";
import type { PlanView } from "../../sim/sensors.ts";
import { EXTRA_INPUTS, OUTPUT_SIZE, RAY_FEATURES } from "../../sim/sensors.ts";
import data from "./brains.json";
import type { Founder } from "./room.ts";

// Four of the trained creatures that start the Live World, copied from public/live-founders.json: that file is 65 kB, this page needs less.
export const FOUNDERS: readonly Founder[] = data.map((f) => ({ name: f.name, plan: f.plan, genome: Float32Array.from(f.genome) }));

const sizesOf = (p: PlanView): number[] => {
  const memory = p.memoryShort + p.memoryLong;
  return [p.rayCount * (RAY_FEATURES + 2) + EXTRA_INPUTS + memory, ...p.hiddenLayers, OUTPUT_SIZE + memory];
};

// The same body with a random brain, as a creature is before any training.
export function untrained(f: Founder, seed: number): Founder {
  const genome = randomGenome(sizesOf(f.plan), createRng(seed));
  if (genome.length !== f.genome.length || genome.length !== genomeLength(sizesOf(f.plan))) throw new Error("brain sizes differ");
  return { name: "Untrained", plan: f.plan, genome };
}
