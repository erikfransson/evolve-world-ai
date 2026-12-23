import type { Founder } from "../../live/founders.ts";
import { loadFounders } from "../shared/founders.ts";
import { DEFAULT_ECO_CONFIG } from "../../sim/ecoConfig.ts";
import { layerSizes, randomGenome } from "../../sim/brain.ts";
import { Ecosystem } from "../../sim/ecosystem.ts";
import type { CastMember, EcoCreature } from "../../sim/ecosystem.ts";
import { createRng } from "../../sim/rng.ts";
import { wrapAngle } from "../../sim/angle.ts";

// The world behind the lower half of the page: a small Ecosystem run by the real engine, with the trained creatures the Live World starts from.
// Every section draws the same world, so the creature on screen, its rays and its brain belong together.
export const WORLD_W = 2400;
export const WORLD_H = 1500;
const MAX_POPULATION = 100;
const SPEED = 1.1; // times real time
const WARMUP_SECONDS = 14; // so the first picture is a settled crowd
const SLICE_MS = 9; // of the opening at once, so the page stays smooth while the crowd settles
const RECENT = 12;
const MAX_CATCH_UP = 4; // ticks in one frame at most
// The families in the opening crowd, by founder id. The Oracle leads: 12 rays all around it and the biggest brain.
const FAMILIES = [
  { id: "oracle", count: 16, hue: 192 },
  { id: "gentle", count: 14, hue: 268 },
  { id: "pathfinder", count: 12, hue: 350 },
  { id: "grazer", count: 12, hue: 222 },
] as const;

type Family = Pick<Founder, "id" | "name" | "plan" | "genome">;

// Stand-ins with random brains, for when the trained ones cannot be loaded.
export function untrained(): Family[] {
  const rng = createRng(1);
  const plan = { rayCount: 9, raySpread: Math.PI, rayLength: 160, hiddenLayers: [16, 16], memoryShort: 1, memoryLong: 1 };
  return FAMILIES.map(({ id }) => ({ id, name: "Untrained", plan, genome: Float32Array.from(randomGenome(layerSizes(DEFAULT_ECO_CONFIG, plan), rng)) }));
}

// Where a creature is drawn: between its places at the last two ticks. The rays of a tick are sensed at its start, so they fit the place `to`.
export interface Pose {
  x: number;
  y: number;
  heading: number;
}
interface Track {
  from: Pose;
  to: Pose;
}

const still = (m: EcoCreature): Pose => ({ x: m.creature.state.x, y: m.creature.state.y, heading: m.creature.state.heading });

export class Life {
  eco!: Ecosystem;
  readonly names = new Map<number, string>(); // founder id to its family's name
  born = 0; // since the visitor came
  private followedId = -1;
  private readonly recent: number[] = []; // followed before, so another one means a new one
  private tracks = new Map<number, Track>();
  private debt = 0; // ticks due, the fraction is how far the picture is between two ticks
  private bornBefore = 0;
  private readonly founders: readonly Family[];
  private seed: number;

  constructor(founders: readonly Family[], seed = 5) {
    this.founders = founders;
    this.seed = seed;
    this.begin();
  }

  // A new crowd of the founders in a new world: at the start, and should every creature ever die.
  private begin(): void {
    const seed = this.seed++;
    const base = DEFAULT_ECO_CONFIG;
    const config = {
      ...base,
      seed,
      world: { ...base.world, width: WORLD_W, height: WORLD_H, foodDensity: 0.55, poisonDensity: 0.06 },
      eco: { ...base.eco, maxPopulation: MAX_POPULATION, foodRegrow: 0.06, foodMaxDensity: 0.75, wasm: false, structuralRate: 0, planDrift: 0, aging: true },
    };
    const rng = createRng(seed);
    const cast: CastMember[] = [];
    this.names.clear();
    this.tracks.clear();
    for (const f of FAMILIES) {
      const founder = this.founders.find((x) => x.id === f.id);
      if (!founder) continue;
      for (let i = 0; i < f.count; i++) {
        this.names.set(cast.length, founder.name);
        cast.push({ species: 0, plan: founder.plan, genome: founder.genome, x: rng.range(60, WORLD_W - 60), y: rng.range(60, WORLD_H - 60), heading: rng.range(0, 2 * Math.PI), hue: (f.hue + rng.range(-9, 9) + 360) % 360, energy: rng.range(50, 110) });
      }
    }
    this.eco = new Ecosystem(config, null, { cast });
    this.bornBefore = -this.born;
  }

  // Runs the opening for up to ms, true when it is over: the scattered crowd has settled by then and there is someone to follow.
  settle(ms = Infinity): boolean {
    const until = performance.now() + ms;
    const warmup = Math.round(WARMUP_SECONDS / this.eco.config.dt);
    while (this.eco.tick < warmup && !this.eco.extinct) {
      this.eco.step();
      if (performance.now() > until) return false;
    }
    this.bornBefore = this.eco.births;
    this.tick();
    return true;
  }

  // Moves on by dt seconds of the visitor's time.
  advance(dt: number): void {
    this.debt = Math.min(MAX_CATCH_UP, this.debt + (dt * SPEED) / this.eco.config.dt);
    for (; this.debt >= 1; this.debt--) this.tick();
  }

  private tick(): void {
    if (this.eco.extinct) this.begin();
    const next = new Map<number, Track>();
    for (const m of this.eco.members) {
      const to = still(m);
      next.set(m.id, { from: this.tracks.get(m.id)?.to ?? to, to });
    }
    this.tracks = next;
    this.eco.step();
    this.born = this.eco.births - this.bornBefore;
    if (!this.followed) this.follow(this.pick());
  }

  pose(m: EcoCreature, out: Pose): Pose {
    const t = this.tracks.get(m.id);
    if (!t) return Object.assign(out, still(m)); // born in the last tick
    const k = this.debt;
    out.x = t.from.x + (t.to.x - t.from.x) * k;
    out.y = t.from.y + (t.to.y - t.from.y) * k;
    out.heading = t.from.heading + wrapAngle(t.to.heading - t.from.heading) * k;
    return out;
  }

  get followed(): EcoCreature | undefined {
    return this.eco.get(this.followedId);
  }

  follow(m: EcoCreature | undefined): void {
    this.followedId = m?.id ?? -1;
    if (this.recent.push(this.followedId) > RECENT) this.recent.shift();
  }

  familyOf(m: EcoCreature): string {
    return this.names.get(m.founderId) ?? "";
  }

  // The next creature worth following: one with many rays, well fed and away from the walls.
  pick(): EcoCreature | undefined {
    let best: EcoCreature | undefined;
    let bestScore = -Infinity;
    for (const m of this.eco.members) {
      if (this.recent.includes(m.id)) continue;
      const s = m.creature.state;
      const wall = Math.min(s.x, s.y, WORLD_W - s.x, WORLD_H - s.y);
      const score = 40 * m.creature.rays.length + Math.min(150, s.energy) + 0.5 * Math.min(300, wall);
      if (score > bestScore) [best, bestScore] = [m, score];
    }
    return best;
  }

  // The living creature nearest to a point of the world, within reach.
  near(x: number, y: number, reach: number): EcoCreature | undefined {
    let best: EcoCreature | undefined;
    let bestD = reach;
    for (const m of this.eco.members) {
      const d = Math.hypot(m.creature.state.x - x, m.creature.state.y - y);
      if (d < bestD) [best, bestD] = [m, d];
    }
    return best;
  }
}

export async function loadLife(): Promise<Life> {
  const founders = await loadFounders();
  const life = new Life(FAMILIES.some((f) => founders.some((x) => x.id === f.id)) ? founders : untrained());
  while (!life.settle(SLICE_MS)) await new Promise((ok) => setTimeout(ok));
  return life;
}
