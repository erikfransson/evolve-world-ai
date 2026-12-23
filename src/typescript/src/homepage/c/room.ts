import { DEFAULT_CONFIG } from "../../sim/config.ts";
import type { EngineConfig } from "../../sim/config.ts";
import { Creature } from "../../sim/creature.ts";
import { Crowd } from "../../sim/crowd.ts";
import { mutate } from "../../sim/ga.ts";
import { clamp } from "../../sim/mathUtil.ts";
import { collide, decaysFor, settle, stepBody } from "../../sim/physics.ts";
import { createRng } from "../../sim/rng.ts";
import { OUT_THRUST, OUT_TURN, thrustCommand } from "../../sim/sensors.ts";
import type { PlanView } from "../../sim/sensors.ts";
import { Terrain } from "../../sim/terrain.ts";
import { HIT_FOOD } from "../../sim/types.ts";
import type { CreatureState, Genome } from "../../sim/types.ts";
import { World } from "../../sim/world.ts";
import type { Disc } from "./walls.ts";

// A small world of the real engine: its creatures sense, think, move, bump and eat with the code of src/sim, driven by trained brains.
// Only the walls are the page's own. Every list here has a fixed bound.

export interface Founder {
  name: string;
  plan: PlanView;
  genome: Genome;
}

export interface RoomOptions {
  width: number; // world units, a creature is 24 wide
  height: number;
  walls: readonly Disc[];
  founders: readonly Founder[];
  population: number; // creatures at the start, and the fewest there ever are
  maxPopulation: number; // well fed creatures have children up to here
  food: number; // pieces the room keeps lying around by itself
  maxFood: number; // with the visitor's; the oldest one makes room
  seed: number;
}

export interface Member {
  creature: Creature;
  family: number; // index into founders
  px: number; // the pose one tick ago, for drawing between ticks
  py: number;
  ph: number;
  born: number; // tick
  fading: number; // tick it died, -1 while alive
  eaten: number;
  bumped: number; // tick of the last wall bump
}

export interface Bump {
  owner: number; // of the wall
  dx: number; // unit vector into the wall
  dy: number;
}

export type RoomEffect = { kind: "drop" | "eat" | "birth"; at: number; x: number; y: number; family: number };

export const RADIUS = DEFAULT_CONFIG.creature.radius;
const SIGHT = 170; // the longest rays of the founders
const FOOD_ENERGY = 50; // as in the Live World
const BIRTH_AT = 260; // energy
const START = 110;
const FLOOR = 40; // the last `population` creatures do not starve below this
const BIRTH_WAIT = 90; // ticks between two births of one parent
const REGROW = 6; // ticks between two pieces the room adds
const FOOD_ROOM = 10; // units kept free around a piece of food
const FADE_TICKS = 24;
const MUTATION = DEFAULT_CONFIG.ga;
const MAX_EFFECTS = 48;
const BUMP_SPEED = 25; // units/s lost into a wall that count as a bump
const BUMP_WAIT = 12; // ticks

// The engine's world with walls of our own instead of a generated map.
class WalledWorld extends World {
  override readonly terrain: Terrain;
  constructor(config: EngineConfig, capacity: number, terrain: Terrain) {
    super(config, capacity);
    this.terrain = terrain;
  }
}

export class Room {
  tick = 0;
  readonly members: Member[] = [];
  readonly effects: RoomEffect[] = [];
  readonly bumps: Bump[] = []; // since the page last emptied it
  readonly bornAt: Float64Array; // tick each food slot was filled
  world!: World;
  births = 0;
  private config!: EngineConfig;
  private terrain!: Terrain;
  private walls: readonly Disc[] = [];
  private crowd!: Crowd;
  private states: CreatureState[] = [];
  private readonly o: RoomOptions;
  private readonly rng;
  private readonly decays;

  constructor(o: RoomOptions) {
    this.o = o;
    this.rng = createRng(o.seed);
    this.bornAt = new Float64Array(o.maxFood);
    this.build(o.width, o.height, o.walls);
    this.decays = decaysFor(this.config);
    for (let i = 0; i < o.population; i++) this.add(i % o.founders.length, o.founders[i % o.founders.length]!.genome);
    for (let i = 0; i < o.food; i++) this.scatter();
    this.senseAll();
  }

  get width(): number {
    return this.config.world.width;
  }
  get height(): number {
    return this.config.world.height;
  }

  // The same creatures and food in a room of another size or with other walls.
  resize(width: number, height: number, walls: readonly Disc[]): void {
    const old = this.world;
    const born = this.bornAt.slice();
    const [sx, sy] = [width / this.width, height / this.height];
    this.build(width, height, walls);
    for (let i = 0; i < old.count; i++) {
      if (old.kinds[i] !== HIT_FOOD) continue;
      const at = this.free(old.xs[i]! * sx, old.ys[i]! * sy, FOOD_ROOM);
      this.put(at.x, at.y, born[i]!);
    }
    this.members.forEach((m) => {
      const s = m.creature.state;
      const at = this.free(s.x * sx, s.y * sy, RADIUS + 1);
      m.px = s.x = at.x;
      m.py = s.y = at.y;
      const fresh = this.make(m.creature.brain.genome.slice(), m.family, s.x, s.y, s.heading);
      Object.assign(fresh.state, s);
      m.creature = fresh;
    });
    this.senseAll();
  }

  // Drops one piece of food as near to (x, y) as the walls allow. When the room is full the oldest piece goes.
  dropFood(x: number, y: number): void {
    const at = this.free(x, y, FOOD_ROOM);
    this.put(at.x, at.y, this.tick);
    this.effect("drop", at.x, at.y, 0);
  }

  // One tick of the engine.
  step(): void {
    this.tick++;
    const { members, config, terrain, world } = this;
    for (const m of members) {
      const c = m.creature;
      const s = c.state;
      m.px = s.x;
      m.py = s.y;
      m.ph = s.heading;
      if (m.fading >= 0) continue;
      c.think(); // on what it sensed at the end of the last tick
      const out = c.outputs;
      stepBody(s, out[OUT_TURN]!, thrustCommand(out[OUT_THRUST]!, config.creature.brakeThreshold), config, this.decays, c.heading, c.upkeep);
      const speedX = s.vx;
      const speedY = s.vy;
      terrain.keepOut(s, RADIUS, config.creature.wallBounce);
      if (s.vx !== speedX || s.vy !== speedY) this.bump(m, speedX - s.vx, speedY - s.vy);
      const item = c.eat(world);
      if (item >= 0) {
        m.eaten++;
        this.effect("eat", world.xs[item]!, world.ys[item]!, m.family);
        world.removeItem(item);
      }
    }
    for (let i = 0; i < members.length; i++) {
      const a = members[i]!;
      if (a.fading >= 0) continue;
      for (let j = i + 1; j < members.length; j++) if (members[j]!.fading < 0) collide(a.creature.state, members[j]!.creature.state, RADIUS, 1);
    }
    this.livesAndDeaths();
    if (this.tick % REGROW === 0 && this.foodCount() < this.o.food) this.scatter();
    this.senseAll();
  }

  // Senses and thinks where everything stands, without moving on.
  look(): void {
    this.senseAll();
    for (const m of this.members) if (m.fading < 0) m.creature.think();
  }

  foodCount(): number {
    let n = 0;
    for (let i = 0; i < this.world.count; i++) if (this.world.kinds[i] === HIT_FOOD) n++;
    return n;
  }

  living(): number {
    return this.members.reduce((n, m) => n + (m.fading < 0 ? 1 : 0), 0);
  }

  private build(width: number, height: number, walls: readonly Disc[]): void {
    const d = DEFAULT_CONFIG;
    this.walls = walls;
    this.config = {
      seed: this.o.seed,
      dt: d.dt,
      world: { ...d.world, width, height, foodEnergy: FOOD_ENERGY },
      creature: { ...d.creature, startEnergy: 50, rayLength: SIGHT, seesCreatures: true, neuronCost: 0.0025, rayCost: 0.01 },
      brain: d.brain,
    };
    this.terrain = new Terrain(walls, null, width, height);
    this.world = new WalledWorld(this.config, this.o.maxFood, this.terrain);
    this.crowd = new Crowd(this.config, this.o.maxPopulation);
  }

  private senseAll(): void {
    const { members, states } = this;
    states.length = members.length;
    for (let i = 0; i < members.length; i++) states[i] = members[i]!.creature.state;
    this.crowd.rebuild(states, members.length);
    for (let i = 0; i < members.length; i++) if (members[i]!.fading < 0) members[i]!.creature.sense(this.world, this.crowd, i);
  }

  // The dead fade out; more food than the room needs makes the population grow, and it shrinks back when the food is gone.
  private livesAndDeaths(): void {
    const { members, o } = this;
    let living = this.living();
    for (let i = members.length - 1; i >= 0; i--) {
      const m = members[i]!;
      const s = m.creature.state;
      if (m.fading >= 0) {
        if (this.tick - m.fading > FADE_TICKS) members.splice(i, 1);
        continue;
      }
      if (living <= o.population) s.energy = Math.max(s.energy, FLOOR);
      settle(s);
      if (!s.alive) {
        m.fading = this.tick;
        living--;
      } else if (s.energy >= BIRTH_AT) {
        if (members.length >= o.maxPopulation || this.tick - m.born < BIRTH_WAIT) s.energy = BIRTH_AT;
        else {
          s.energy /= 2;
          m.born = this.tick;
          const genome = m.creature.brain.genome.slice();
          mutate(genome, MUTATION.mutationRate, MUTATION.mutationStd, this.rng);
          this.add(m.family, genome, s).creature.state.energy = s.energy;
          this.effect("birth", s.x, s.y, m.family);
          this.births++;
          living++;
        }
      }
    }
  }

  private make(genome: Genome, family: number, x: number, y: number, heading: number): Creature {
    return new Creature(this.config, genome, x, y, heading, this.o.founders[family]!.plan);
  }

  // A new creature beside its parent, or at a free random place.
  private add(family: number, genome: Genome, parent?: CreatureState): Member {
    const a = this.rng.range(0, 2 * Math.PI);
    const near = parent ? { x: parent.x + 2.1 * RADIUS * Math.cos(a), y: parent.y + 2.1 * RADIUS * Math.sin(a) } : { x: this.rng.range(0, this.width), y: this.rng.range(0, this.height) };
    const at = this.free(near.x, near.y, RADIUS + 1);
    const creature = this.make(genome, family, at.x, at.y, a);
    creature.state.energy = START;
    const m: Member = { creature, family, px: at.x, py: at.y, ph: a, born: this.tick, fading: -1, eaten: 0, bumped: -BUMP_WAIT };
    this.members.push(m);
    return m;
  }

  private bump(m: Member, ix: number, iy: number): void {
    const hit = Math.hypot(ix, iy);
    if (hit < BUMP_SPEED || this.tick - m.bumped < BUMP_WAIT) return;
    m.bumped = this.tick;
    const s = m.creature.state;
    let owner = -1;
    let best = 1; // units
    for (const w of this.walls) {
      const gap = Math.hypot(w.x - s.x, w.y - s.y) - w.r - RADIUS;
      if (gap < best) {
        best = gap;
        owner = w.owner;
      }
    }
    if (owner >= 0 && this.bumps.length < 16) this.bumps.push({ owner, dx: ix / hit, dy: iy / hit });
  }

  // A piece of food at a random place with room around it.
  private scatter(): void {
    for (let tries = 0; tries < 12; tries++) {
      const x = this.rng.range(24, this.width - 24);
      const y = this.rng.range(24, this.height - 24);
      if (this.terrain.touchesRock(x, y, RADIUS + 8)) continue;
      this.put(x, y, this.tick);
      return;
    }
  }

  private put(x: number, y: number, born: number): void {
    const { world, bornAt } = this;
    let i = world.addItem(x, y, HIT_FOOD);
    if (i < 0) {
      i = 0;
      for (let k = 1; k < world.count; k++) if (bornAt[k]! < bornAt[i]!) i = k;
      world.setItem(i, x, y, HIT_FOOD);
    }
    bornAt[i] = born;
  }

  private free(x: number, y: number, radius: number): { x: number; y: number } {
    const m = radius + 2;
    return this.terrain.nearestFree(clamp(x, m, this.width - m), clamp(y, m, this.height - m), radius);
  }

  private effect(kind: RoomEffect["kind"], x: number, y: number, family: number): void {
    if (this.effects.length >= MAX_EFFECTS) this.effects.shift();
    this.effects.push({ kind, at: this.tick, x, y, family });
  }
}
