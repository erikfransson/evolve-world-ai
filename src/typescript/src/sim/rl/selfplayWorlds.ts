import type { EcoConfig } from "../ecoConfig.ts";
import { Ecosystem } from "../ecosystem.ts";
import type { CastMember, ItemSpot } from "../ecosystem.ts";
import { itemsPerDensity } from "../config.ts";
import { MAP_DENSITY_MAX } from "../terrain.ts";
import { createRng, deriveSeed } from "../rng.ts";
import { planUpkeep } from "../sensors.ts";
import { speciesList } from "../species.ts";
import { HIT_FOOD, HIT_POISON } from "../types.ts";
import { SenseKernels } from "../wasm/senseKernels.ts";
import { BLANK_ENV, charger, envConfig } from "./env.ts";
import type { Learner } from "./env.ts";
import type { CrowdGroup, CrowdWorld } from "./crowdRollout.ts";

// T11 self-play worlds (design: t11-design.md section 4): eight regimes, each a Live-rules world with food drawn as a scarcity ratio,
// an episode length and a start energy chosen so that a body that does not eat dies. Everything here is a function of (regime, seed).

export const REGIMES = ["plains", "hub", "raid", "famine", "blight", "mire", "season", "brawl"] as const;
export type Regime = (typeof REGIMES)[number];

// The Live rules the worlds copy from server/src/config.ts liveConfig (a test keeps them equal).
export const LIVE_RULES = {
  world: { foodEnergy: 50, poisonDamage: 50 },
  eco: { collisionDamage: true, killEnergy: 5, thinkEvery: 1 },
  creature: { rayCost: 0.01, neuronCost: 0.0025 },
} as const;

export interface EcoPatch {
  world: Partial<EcoConfig["world"]>;
  eco: Partial<EcoConfig["eco"]>;
  creature: Partial<EcoConfig["creature"]>;
}

export interface Spot { x: number; y: number; heading: number }
export type PlacementMode = "spread" | "edges" | "raid";

export interface WorldDraw {
  regime: Regime;
  seed: number;
  size: [number, number];
  crowd: number; // bodies in all, the sum of the group sizes given to placeGroups
  seconds: number; // episode length T
  energy: number; // every body's start energy E0
  rho: number; // scarcity ratio, see BURN
  food: number; // food items at the start
  regrow: number; // food items per second, whole world (before seasons)
  poison: number; // poison items at the start
  patch: EcoPatch; // apply to envConfig(BLANK_ENV, seed) (configFor does)
  items: ItemSpot[] | null; // explicit start items (hub), else the engine scatters them
  placement: { mode: PlacementMode; clusterSize: number; clusterRadius: number };
}

// Energy a body burns per second while cruising (founder upkeep about 2.1 plus about half thrust at 4/s full-thrust cost). rho is the
// share of the crowd that this burn could keep alive on the world's food over T: rho = (start food + regrowth x T) x foodEnergy / (crowd x BURN x T).
export const BURN = 4;
export const STILL_UPKEEP = 2.1; // upkeep of a founder-like body, which a still body pays (planUpkeep: living 2 + rays + neurons)

interface Spec {
  crowd: [number, number];
  seconds: [number, number];
  area: [number, number]; // world area per body
  rho: [number, number];
  startShare: number; // share of the food supply that is on the ground at the start
  poisonPerFood: [number, number];
  mode: PlacementMode;
  ramShare?: number;
  extra?: (p: EcoPatch, rng: ReturnType<typeof createRng>, d: { seconds: number }) => void;
  hub?: [number, number]; // patch radius as a share of the short side
  raid?: [number, number]; // raiders cluster size
}

// Mean of ecoConfig seasonFactor over one full year with winterFood 0.4: (1 + 0.4) / 2 (a test integrates the engine curve).
// The engine starts every world at mid-summer (t = 0, winterness 0) and has no phase offset, so season worlds cannot start in late summer.
const SEASON_MEAN = 0.7;

const SPECS: Record<Regime, Spec> = {
  plains: { crowd: [16, 30], seconds: [120, 150], area: [60_000, 100_000], rho: [1.0, 1.6], startShare: 0.6, poisonPerFood: [0.1, 0.3], mode: "spread" },
  hub: { crowd: [20, 40], seconds: [150, 150], area: [60_000, 100_000], rho: [1.0, 1.6], startShare: 0.6, poisonPerFood: [0.1, 0.3], mode: "edges", hub: [0.15, 0.25] },
  raid: { crowd: [20, 36], seconds: [150, 180], area: [60_000, 100_000], rho: [1.4, 2.0], startShare: 0.6, poisonPerFood: [1, 2], mode: "raid", raid: [6, 12] },
  famine: { crowd: [12, 24], seconds: [150, 180], area: [120_000, 200_000], rho: [1.25, 1.75], startShare: 0.8 /* gate: at rho 0.75-1.05 founders died 94% in famine, at 1.1-1.5 72%, here 52-60%; the scarcity is the wide world */, poisonPerFood: [0.1, 0.3], mode: "spread" },
  blight: { crowd: [16, 30], seconds: [120, 150], area: [60_000, 100_000], rho: [1.6, 2.2], startShare: 0.6, poisonPerFood: [2, 2.5], mode: "spread" },
  mire: { crowd: [16, 30], seconds: [150, 150], area: [60_000, 100_000], rho: [1.2, 1.5], startShare: 0.6, poisonPerFood: [0.1, 0.3], mode: "spread",
    extra: (p, rng) => { p.world.slowDensity = rng.range(0.25, MAP_DENSITY_MAX.slowDensity); } },
  season: { crowd: [16, 30], seconds: [180, 180], area: [60_000, 100_000], rho: [1.2, 1.8], startShare: 0.6, poisonPerFood: [0.1, 0.3], mode: "spread",
    extra: (p, _r, d) => { p.eco.seasons = true; p.eco.yearMinutes = d.seconds / 60; p.eco.winterFood = 0.4; } },
  brawl: { crowd: [10, 20], seconds: [120, 120], area: [30_000, 50_000], rho: [1.25, 1.75], startShare: 0.6, poisonPerFood: [0.1, 0.3], mode: "spread", ramShare: 0.5 },
};

export const SPEC_OF = (r: Regime): Readonly<Spec> => SPECS[r];
export const START_ENERGY_SHARE: [number, number] = [0.34, 0.41]; // E0 = T x share x STILL_UPKEEP, so a still body dies at 0.33 to 0.42 T

export function draw(regime: Regime, seed: number): WorldDraw {
  const s = SPECS[regime];
  const rng = createRng(deriveSeed(seed, 0x5e1f ^ REGIMES.indexOf(regime)));
  const crowd = rng.int(s.crowd[1] - s.crowd[0] + 1) + s.crowd[0];
  const seconds = Math.round(rng.range(s.seconds[0], s.seconds[1]));
  const energy = Math.round(seconds * rng.range(START_ENERGY_SHARE[0], START_ENERGY_SHARE[1]) * STILL_UPKEEP);
  const area = crowd * rng.range(s.area[0], s.area[1]);
  const aspect = rng.range(0.6, 1);
  const long = Math.sqrt(area / aspect);
  const size: [number, number] = [Math.round(long), Math.round(area / long)];
  const rho = rng.range(s.rho[0], s.rho[1]);
  const total = (rho * crowd * BURN * seconds) / LIVE_RULES.world.foodEnergy; // food items over the episode
  const seasonal = regime === "season" ? SEASON_MEAN : 1;
  const food = Math.max(1, Math.round(total * s.startShare));
  const regrow = (total * (1 - s.startShare)) / (seconds * seasonal);
  const poison = Math.round(food * rng.range(s.poisonPerFood[0], s.poisonPerFood[1]));
  const per = itemsPerDensity({ world: { width: size[0], height: size[1] } as EcoConfig["world"] });
  const patch: EcoPatch = {
    world: { width: size[0], height: size[1], foodDensity: food / per, poisonDensity: poison / per, foodEnergy: LIVE_RULES.world.foodEnergy, poisonDamage: LIVE_RULES.world.poisonDamage },
    eco: { maxPopulation: crowd, foodRegrow: regrow / per, foodMaxDensity: food / per, poisonRegrow: 0, poisonMaxDensity: poison / per, collisionDamage: LIVE_RULES.eco.collisionDamage, killEnergy: LIVE_RULES.eco.killEnergy, thinkEvery: LIVE_RULES.eco.thinkEvery },
    creature: { rayCost: LIVE_RULES.creature.rayCost, neuronCost: LIVE_RULES.creature.neuronCost },
  };
  if (s.ramShare !== undefined) patch.eco.ramShare = s.ramShare;
  s.extra?.(patch, rng, { seconds });
  let items: ItemSpot[] | null = null;
  if (s.hub) {
    const [w, h] = size;
    const R = rng.range(s.hub[0], s.hub[1]) * Math.min(w, h);
    const cx = w / 2, cy = h / 2;
    items = [];
    const nHub = Math.round(food * 0.6);
    for (let k = 0; k < nHub; k++) {
      const a = rng.next() * 2 * Math.PI, d = R * Math.sqrt(rng.next());
      items.push({ x: cx + d * Math.cos(a), y: cy + d * Math.sin(a), kind: HIT_FOOD });
    }
    for (let k = nHub; k < food; k++) items.push({ x: rng.range(20, w - 20), y: rng.range(20, h - 20), kind: HIT_FOOD });
    for (let k = 0; k < poison; k++) items.push({ x: rng.range(20, w - 20), y: rng.range(20, h - 20), kind: HIT_POISON });
  }
  const clusterSize = s.raid ? rng.int(s.raid[1] - s.raid[0] + 1) + s.raid[0] : 0;
  return { regime, seed, size, crowd, seconds, energy, rho, food, regrow, poison, patch, items, placement: { mode: s.mode, clusterSize: Math.min(clusterSize, crowd - 1), clusterRadius: 60 } };
}

// Regime for an episode seed, equal weights.
export const regimeOf = (seed: number): Regime => REGIMES[createRng(deriveSeed(seed, 0x4e61)).int(REGIMES.length)]!;

export function applyPatch(base: EcoConfig, p: EcoPatch): EcoConfig {
  return { ...base, world: { ...base.world, ...p.world }, eco: { ...base.eco, ...p.eco }, creature: { ...base.creature, ...p.creature } };
}

// The engine config of a drawn world: the Arena's no-births base plus the draw's patch.
export const configFor = (w: WorldDraw): EcoConfig => applyPatch(envConfig({ ...BLANK_ENV, size: w.size }, w.seed), w.patch);

// Start spots for groups of the given sizes (sum = w.crowd, group 0 first; any other sum is placed as given).
// spread: uniform. edges: group g sits in a band along wall g mod 4 (hub: the patch lies between them). raid: the last group (or the
// last clusterSize bodies when there is one group) starts together within clusterRadius of one point, the rest spread.
export function placeGroups(w: WorldDraw, sizes: readonly number[]): Spot[][] {
  const rng = createRng(deriveSeed(w.seed, 0x91ac));
  const [W, H] = w.size;
  const r = 14;
  const uni = (): Spot => ({ x: rng.range(r, W - r), y: rng.range(r, H - r), heading: rng.next() * 2 * Math.PI });
  const band = Math.min(W, H) * 0.12;
  const edge = (g: number): Spot => {
    const side = g % 4;
    const a = rng.range(r, band), along = side < 2 ? rng.range(r, W - r) : rng.range(r, H - r);
    const [x, y] = side === 0 ? [along, a] : side === 1 ? [along, H - a] : side === 2 ? [a, along] : [W - a, along];
    return { x, y, heading: rng.next() * 2 * Math.PI };
  };
  const cx = rng.range(0.2 * W, 0.8 * W), cy = rng.range(0.2 * H, 0.8 * H);
  const cluster = (): Spot => {
    const a = rng.next() * 2 * Math.PI, d = w.placement.clusterRadius * Math.sqrt(rng.next());
    return { x: Math.min(W - r, Math.max(r, cx + d * Math.cos(a))), y: Math.min(H - r, Math.max(r, cy + d * Math.sin(a))), heading: rng.next() * 2 * Math.PI };
  };
  const mode = w.placement.mode;
  return sizes.map((n, g) => {
    const out: Spot[] = [];
    for (let k = 0; k < n; k++) {
      if (mode === "edges") out.push(edge(g));
      else if (mode === "raid" && ((sizes.length > 1 && g === sizes.length - 1) || (sizes.length === 1 && k >= n - w.placement.clusterSize))) out.push(cluster());
      else out.push(uni());
    }
    return out;
  });
}

// A group to play: the league member (name), its learner (plan and genome; a learning group's genome is replaced by its policy's theta),
// and the policy index it trains (null for a frozen member).
export interface GroupSpec extends CrowdGroup { learner: Learner }

// The CrowdWorld of a draw (crowdRollout.ts): groups' counts must sum to w.crowd. Bodies are in group order, placed by placeGroups.
export function buildWorld(w: WorldDraw, groups: readonly GroupSpec[]): CrowdWorld {
  const config = configFor(w);
  const spots = placeGroups(w, groups.map((g) => g.count));
  const hue = speciesList(config)[0]!.hue;
  const cast: CastMember[] = groups.flatMap((g, i) => spots[i]!.map((s) => ({ species: 0, plan: g.learner.plan, genome: g.learner.genome, x: s.x, y: s.y, heading: s.heading, hue: i === 0 ? 48 : hue < 0 ? 205 : hue, energy: w.energy })));
  return { config, cast, ...(w.items ? { items: w.items } : {}), seconds: w.seconds, groups: groups.map(({ name, count, policy }) => ({ name, count, policy })) };
}

// ---- regime gate (design section 4) ----

export interface GateRow {
  regime: Regime;
  seeds: number;
  still: number; // mean lived share of T, a crowd of still bodies
  straight: number; // same, full-thrust straight bodies
  foundersDead: number; // mean share of founder bodies dead by T
  foundersLife: number; // mean lived share of founder bodies
  mixedStill: number; // still probes among founders
  mixedStraight: number;
  pass: boolean;
}
export const GATE = { probeMax: 0.45, deadMin: 0.3, deadMax: 0.7 } as const;

export interface PlayResult { lived: number[]; dead: number } // lived share of T per body

// Plays one drawn world with the given learner per body (round robin from `bodies`); group sizes are all one group.
export function playWorld(w: WorldDraw, bodies: readonly Learner[], kernels?: SenseKernels): PlayResult {
  const config = configFor(w);
  const spots = placeGroups(w, [w.crowd])[0]!;
  const hue = speciesList(config)[0]!.hue;
  const cast: CastMember[] = spots.map((s, k) => ({ species: 0, plan: bodies[k % bodies.length]!.plan, genome: bodies[k % bodies.length]!.genome, x: s.x, y: s.y, heading: s.heading, hue: hue < 0 ? 205 : hue, energy: w.energy }));
  const k = kernels ?? (config.eco.wasm ? SenseKernels.create(config) : null) ?? undefined;
  const eco = new Ecosystem(config, null, { cast, items: w.items ?? undefined, kernels: k });
  const ticks = Math.round(w.seconds / config.dt);
  const diedAt = new Array<number>(w.crowd).fill(ticks);
  let tick = 0;
  eco.onDeath = (m) => { if (m.id < w.crowd) diedAt[m.id] = tick; };
  for (let t = 0; t < ticks; t++) { tick = t + 1; eco.step(); }
  return { lived: diedAt.map((d) => d / ticks), dead: diedAt.filter((d) => d < ticks).length / w.crowd };
}

const mean = (a: readonly number[]): number => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);

// Upkeep per second of a body under the Live rules, to check STILL_UPKEEP against.
export const upkeepOf = (l: Learner): number => planUpkeep(l.plan, applyPatch(envConfig(BLANK_ENV, 1), { world: {}, eco: {}, creature: LIVE_RULES.creature }));

// Runs the gate for one regime over `seeds`: still and straight bodies (crowds of them, and 2 probes of each among founders) must
// live under GATE.probeMax of T on average, and founder-only worlds must lose GATE.deadMin to deadMax of their bodies by T.
export function regimeGate(regime: Regime, founders: readonly Learner[], seeds: readonly number[]): GateRow {
  const still = charger("ecosystem", 0), straight = charger("ecosystem", 1);
  const st: number[] = [], sr: number[] = [], fd: number[] = [], fl: number[] = [], ms: number[] = [], mr: number[] = [];
  for (const seed of seeds) {
    const w = draw(regime, seed);
    st.push(mean(playWorld(w, [still]).lived));
    sr.push(mean(playWorld(w, [straight]).lived));
    const f = playWorld(w, founders);
    fd.push(f.dead);
    fl.push(mean(f.lived));
    // probes first: bodies 0..3 alternate still/straight, the rest founders (round robin offsets keep each founder in the mix)
    const mixed = playWorld(w, [still, straight, ...founders]);
    const L = mixed.lived;
    const probe = (rem: number): number[] => L.filter((_, i) => i % (founders.length + 2) === rem);
    ms.push(mean(probe(0)));
    mr.push(mean(probe(1)));
  }
  const row = { regime, seeds: seeds.length, still: mean(st), straight: mean(sr), foundersDead: mean(fd), foundersLife: mean(fl), mixedStill: mean(ms), mixedStraight: mean(mr) };
  return { ...row, pass: row.still < GATE.probeMax && row.straight < GATE.probeMax && row.foundersDead >= GATE.deadMin && row.foundersDead <= GATE.deadMax };
}
