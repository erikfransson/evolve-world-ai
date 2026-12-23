import type { Founder } from "../../../live/founders.ts";
import { Ecosystem } from "../../../sim/ecosystem.ts";
import type { CastMember, EcoCreature } from "../../../sim/ecosystem.ts";
import { DEFAULT_ECO_CONFIG } from "../../../sim/ecoConfig.ts";
import type { EcoConfig } from "../../../sim/ecoConfig.ts";
import { createRng } from "../../../sim/rng.ts";
import type { StatefulRng } from "../../../sim/rng.ts";
import { realmOf } from "./realms.ts";

// A small world of the real engine with the Live World's costs and collisions, where one founder lives with a few others and steers by its own brain.
// Nobody is born and whoever dies is replaced, so the plate never empties.
export const SIDE = 1300;
export const COMPANY = 9;
const NEVER = [1e9, 1e9]; // birth energy out of reach

const config = (seed: number): EcoConfig => {
  const d = DEFAULT_ECO_CONFIG;
  return {
    ...d,
    seed,
    world: { ...d.world, width: SIDE, height: SIDE, foodDensity: 0.7, poisonDensity: 0.16, foodEnergy: 50, poisonDamage: 50 },
    creature: { ...d.creature, neuronCost: 0.0025, rayCost: 0.01 },
    eco: { ...d.eco, wasm: false, collisionDamage: true, killEnergy: 5, maxPopulation: COMPANY + 1, birthEnergyRange: NEVER, foodRegrow: 0.03, foodMaxDensity: 0.7, poisonRegrow: 0.01, poisonMaxDensity: 0.16 },
  };
};

export class Life {
  readonly eco: Ecosystem;
  readonly founder: Founder;
  subject!: EcoCreature;
  private readonly cast: readonly Founder[]; // the subject first
  private readonly living: number[] = []; // id per cast member
  private readonly rng: StatefulRng;

  constructor(founder: Founder, others: readonly Founder[], seed: number) {
    this.founder = founder;
    this.rng = createRng(seed);
    this.cast = [founder, ...Array.from({ length: others.length ? COMPANY : 0 }, (_, i) => others[(i + seed) % others.length]!)];
    this.eco = new Ecosystem(config(seed), null, { cast: this.cast.map((f): CastMember => ({ species: 0, plan: f.plan, genome: f.genome, hue: realmOf(f.id)?.hue ?? 0, ...this.spot() })) });
    this.eco.members.forEach((m, i) => (this.living[i] = m.id));
    this.subject = this.eco.members[0]!;
  }

  step(): void {
    this.eco.step();
    this.cast.forEach((f, i) => {
      if (this.eco.get(this.living[i]!)) return;
      const r = this.eco.insertCreature({ plan: f.plan, genome: f.genome, hue: realmOf(f.id)?.hue ?? 0, name: f.lineage, ...this.spot() });
      if (r.ok) this.living[i] = r.id;
    });
    this.subject = this.eco.get(this.living[0]!) ?? this.subject;
  }

  // The founder a living creature is a copy of, by id in the founders file.
  nameOf(id: number): string {
    return this.cast[this.living.indexOf(id)]?.id ?? "";
  }

  private spot(): { x: number; y: number; heading: number } {
    return { x: this.rng.range(60, SIDE - 60), y: this.rng.range(60, SIDE - 60), heading: this.rng.range(-Math.PI, Math.PI) };
  }
}
