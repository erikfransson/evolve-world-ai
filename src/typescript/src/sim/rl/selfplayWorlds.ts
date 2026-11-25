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
// Behaviour-teaching regimes (T11-B). Not in REGIMES, so the default mix, regimeOf and every existing run keep their draws; ask for them with --regimes.
export const EXTRA_REGIMES = ["ambush", "explore", "predation", "hunt", "search", "roam"] as const;
export const ALL_REGIMES = [...REGIMES, ...EXTRA_REGIMES] as const;
export type Regime = (typeof ALL_REGIMES)[number];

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
export type PlacementMode = "spread" | "edges" | "raid" | "start" | "clusters";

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
  start?: { x: number; y: number }; // search: where the bodies start together
  clusters?: { x: number; y: number; r: number }[]; // roam: the food clusters, bodies start in the gaps between them
  placement: { mode: PlacementMode; clusterSize: number; clusterRadius: number };
  weak?: number[]; // predation: body indices that start at lowEnergy
  lowEnergy?: number; // predation: start energy of the weak bodies
  prey?: number[]; // hunt: body indices that are still low-energy prey dummies (zero brain, no upkeep, never learners)
  decoys?: number[]; // hunt: body indices that are still full-energy decoy dummies
  huntRange?: { prey: [number, number]; decoy: [number, number] }; // hunt: each dummy's start energy drawn uniformly from these ranges (from the world seed) instead of HUNT's fixed ones
}

// Predation knobs (training only, LIVE_RULES stays as is): the share of bodies that start weak, their start energy as a share of E0, and the
// energy a kill pays on top of the victim's (Live: 5). Tune once the T11-A sensing audit says whether creatures can see others' energy.
export const PREDATION = { lowShare: 0.3, lowEnergyShare: 0.3, killEnergy: 60 } as const;
// Hunt knobs (training only): shares of the bodies that are still, zero-upkeep dummies (prey at low energy, decoys at full), their start energies and the kill payout.
export const HUNT = { preyShare: 0.5, decoyShare: 0.2, preyEnergy: 20, decoyEnergy: 150, killEnergy: 60 } as const;
// Explore knobs: rich patches (count, radius as a share of the short side). The patches never regrow.
// Search knobs: the bodies start together within startRadius of a random point, and the nearest food is at least clearMult x the learner's ray length
// (draw's `ray`, 120 by default) from every start, so the food is never in sight at the start. 1 to 3 patches at random spots, varied radius.
export const SEARCH = { patches: [1, 3] as [number, number], radius: [0.1, 0.22] as [number, number], startRadius: 40, clearMult: [1.1, 1.7] as [number, number], baseRay: 120 } as const;
// Roam knobs: several food clusters (6-9, fewer when a long ray leaves less room) whose centres lie spaceMult x the learner's ray length from their nearest neighbour (so the next cluster is out of sight
// from the edge of the last), each holding a weighted share of the food. They never refill (the engine regrows only at random spots, a small 1 - startShare share).
export const ROAM = { clusters: [6, 9] as [number, number], radius: [34, 52] as [number, number], spaceMult: [1.15, 2] as [number, number], weight: [0.6, 1.4] as [number, number] } as const;
export const EXPLORE = { patches: [3, 4] as [number, number], radius: [0.05, 0.08] as [number, number] } as const;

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
  capShare?: number; // food cap as a share of the whole food supply (default: the start food), so regrown items may pile up
  patches?: boolean; // explore: all food in a few far-apart rich patches
  energyShare?: [number, number]; // start energy as a share of T x STILL_UPKEEP (default START_ENERGY_SHARE)
  search?: boolean; // search: bodies start together at a random point, nearly all food in 1-3 patches beyond ray range
  roam?: boolean; // roam: all start food in several small clusters a ray length or two apart, bodies start clear of the clusters
}

// Mean of ecoConfig seasonFactor over one full year with winterFood 0.4: (1 + 0.4) / 2 (a test integrates the engine curve).
// The engine starts every world at mid-summer (t = 0, winterness 0) and has no phase offset, so season worlds cannot start in late summer.
const SEASON_MEAN = 0.7;

const RHO_ROAM: [number, number] = [1.4, 2];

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
  // Approximation: the engine has no bursts, only one item at a time at a random spot, so ambush is a wide world, little food at the start and
  // most of it arriving later one item at a time, with the cap high enough that arrivals wait to be found.
  ambush: { crowd: [12, 20], seconds: [150, 180], area: [120_000, 200_000], rho: [1.25, 1.75], startShare: 0.15, capShare: 0.6, poisonPerFood: [0.1, 0.3], mode: "spread" },
  explore: { crowd: [10, 18], seconds: [150, 180], area: [250_000, 400_000], rho: [1.4, 2.0], startShare: 1, poisonPerFood: [0.1, 0.3], mode: "spread", patches: true },
  predation: { crowd: [12, 20], seconds: [120, 150], area: [30_000, 50_000], rho: [1.3, 1.7], startShare: 0.6, poisonPerFood: [0.1, 0.3], mode: "spread",
    extra: (p) => { p.eco.killEnergy = PREDATION.killEnergy; } },
  hunt: { crowd: [12, 20], seconds: [120, 150], area: [30_000, 50_000], rho: [0.65, 0.85], startShare: 0.6, poisonPerFood: [0.1, 0.3], mode: "spread",
    extra: (p) => { p.eco.killEnergy = HUNT.killEnergy; } },
  search: { crowd: [10, 16], seconds: [150, 180], area: [50_000, 80_000], rho: [1.2, 1.8], startShare: 0.9, poisonPerFood: [0.05, 0.15], mode: "start", energyShare: [0.4, 0.48], search: true },
  roam: { crowd: [12, 20], seconds: [150, 180], area: [20_000, 30_000], rho: [RHO_ROAM[0], RHO_ROAM[1]], startShare: 0.92, poisonPerFood: [0.05, 0.15], mode: "clusters", energyShare: [0.36, 0.44], roam: true },
};

export const SPEC_OF = (r: Regime): Readonly<Spec> => SPECS[r];
export const START_ENERGY_SHARE: [number, number] = [0.34, 0.41]; // E0 = T x share x STILL_UPKEEP, so a still body dies at 0.33 to 0.42 T

const CLEAR_SCALE = [1, 1, 0.7, 0.5, 0.3, 0.15, 0]; // search: clearance factor per attempt, the last needs only the start radius
const ROAM_SCALE = [1, 0.7, 0.5, 0.35, 0.25, 0.15, 0]; // roam: spacing factor per attempt, the last has no spacing limit

export function draw(regime: Regime, seed: number, ray: number = SEARCH.baseRay): WorldDraw { // ray: the learner's ray length, search and roam read it
  const s = SPECS[regime];
  const rng = createRng(deriveSeed(seed, 0x5e1f ^ ALL_REGIMES.indexOf(regime)));
  const crowd = rng.int(s.crowd[1] - s.crowd[0] + 1) + s.crowd[0];
  const seconds = Math.round(rng.range(s.seconds[0], s.seconds[1]));
  const energy = Math.round(seconds * rng.range((s.energyShare ?? START_ENERGY_SHARE)[0], (s.energyShare ?? START_ENERGY_SHARE)[1]) * STILL_UPKEEP);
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
    eco: { maxPopulation: crowd, foodRegrow: regrow / per, foodMaxDensity: (s.capShare ? Math.round(total * s.capShare) : food) / per, poisonRegrow: 0, poisonMaxDensity: poison / per, collisionDamage: LIVE_RULES.eco.collisionDamage, killEnergy: LIVE_RULES.eco.killEnergy, thinkEvery: LIVE_RULES.eco.thinkEvery },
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
  if (s.patches) {
    const [w, h] = size;
    const n = rng.int(EXPLORE.patches[1] - EXPLORE.patches[0] + 1) + EXPLORE.patches[0];
    const R = rng.range(EXPLORE.radius[0], EXPLORE.radius[1]) * Math.min(w, h);
    const m = R + 40;
    let centres: [number, number][] = [];
    let best = -1; // far apart: best of 30 random sets of centres by the smallest gap
    for (let t = 0; t < 30; t++) {
      const c: [number, number][] = Array.from({ length: n }, () => [rng.range(m, w - m), rng.range(m, h - m)]);
      let gap = Infinity;
      for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) gap = Math.min(gap, Math.hypot(c[a]![0] - c[b]![0], c[a]![1] - c[b]![1]));
      if (gap > best) { best = gap; centres = c; }
    }
    items = [];
    for (let k = 0; k < food; k++) {
      const [cx, cy] = centres[k % n]!;
      const a = rng.next() * 2 * Math.PI, d = R * Math.sqrt(rng.next());
      items.push({ x: cx + d * Math.cos(a), y: cy + d * Math.sin(a), kind: HIT_FOOD });
    }
    for (let k = 0; k < poison; k++) items.push({ x: rng.range(20, w - 20), y: rng.range(20, h - 20), kind: HIT_POISON });
  }
  let start: { x: number; y: number } | undefined;
  if (s.search) {
    const [w, h] = size;
    const n = rng.int(SEARCH.patches[1] - SEARCH.patches[0] + 1) + SEARCH.patches[0];
    const short = Math.min(w, h), m = 30;
    let mult = rng.range(SEARCH.clearMult[0], SEARCH.clearMult[1]);
    const centres: { x: number; y: number; r: number }[] = [];
    for (let attempt = 0; attempt < CLEAR_SCALE.length && centres.length === 0; attempt++) {
      // attempt 1 (no patch fits around that start): the middle of the world and the smallest clearance; later ones (very long rays) shrink the clearance until a patch fits
      if (attempt) mult = SEARCH.clearMult[0];
      start = attempt ? { x: w / 2, y: h / 2 } : { x: rng.range(m, w - m), y: rng.range(m, h - m) };
      const clear = mult * ray * CLEAR_SCALE[attempt]! + SEARCH.startRadius;
      for (let t = 0; centres.length < n && t < 300; t++) {
        const r = rng.range(SEARCH.radius[0], SEARCH.radius[1]) * short;
        const c = { x: rng.range(m, w - m), y: rng.range(m, h - m), r };
        if (Math.hypot(c.x - start.x, c.y - start.y) - r >= clear) centres.push(c); // the whole patch lies beyond the clearance (it may spill past the walls a little)
      }
    }
    if (centres.length === 0) throw new Error(`search: no patch fits a ${w}x${h} world with rays of ${ray}`);
    items = [];
    for (let k = 0; k < food; k++) {
      const c = centres[k % centres.length]!;
      const a = rng.next() * 2 * Math.PI, d = c.r * Math.sqrt(rng.next());
      items.push({ x: Math.min(w - 5, Math.max(5, c.x + d * Math.cos(a))), y: Math.min(h - 5, Math.max(5, c.y + d * Math.sin(a))), kind: HIT_FOOD });
    }
    const keep = mult * ray; // poison stays off the start's clearance disc so a lone poison is not the first thing in view
    for (let k = 0, tries = 0; k < poison && tries < 2000; tries++) {
      const x = rng.range(20, w - 20), y = rng.range(20, h - 20);
      if (Math.hypot(x - start!.x, y - start!.y) < Math.min(keep, 0.5 * short)) continue;
      items.push({ x, y, kind: HIT_POISON }); k++;
    }
  }
  let clusters: { x: number; y: number; r: number }[] | undefined;
  if (s.roam) {
    const [w, h] = size;
    const n = rng.int(ROAM.clusters[1] - ROAM.clusters[0] + 1) + ROAM.clusters[0];
    const cl: { x: number; y: number; r: number }[] = [];
    const gap = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);
    for (let attempt = 0; attempt < ROAM_SCALE.length && cl.length < 3; attempt++) { // a long ray does not fit 3 clusters: shrink the spacing until it does
      cl.length = 0;
      const f = ROAM_SCALE[attempt]!;
      for (let t = 0; cl.length < n && t < 4000; t++) {
        const r = rng.range(ROAM.radius[0], ROAM.radius[1]), m = r + 20;
        const c = { x: rng.range(m, w - m), y: rng.range(m, h - m), r };
        if (cl.length === 0) { cl.push(c); continue; }
        const near = Math.min(...cl.map((o) => gap(o, c))); // nearest other cluster: 1.15 to 2 rays away, so the next one is out of sight from the edge of this one
        if (near >= ROAM.spaceMult[0] * ray * f && (f === 0 || near <= ROAM.spaceMult[1] * ray * f)) cl.push(c);
      }
    }
    if (cl.length < 3) throw new Error(`roam: ${cl.length} clusters fit a ${w}x${h} world with rays of ${ray}`);
    const wt = cl.map(() => rng.range(ROAM.weight[0], ROAM.weight[1])), tot = wt.reduce((a, b) => a + b, 0);
    items = [];
    for (let i = 0; i < cl.length; i++) {
      const c = cl[i]!, k = i === cl.length - 1 ? food - items.length : Math.round((food * wt[i]!) / tot);
      for (let j = 0; j < k; j++) { const a = rng.next() * 2 * Math.PI, d = c.r * Math.sqrt(rng.next()); items.push({ x: c.x + d * Math.cos(a), y: c.y + d * Math.sin(a), kind: HIT_FOOD }); }
    }
    for (let k = 0; k < poison; k++) items.push({ x: rng.range(20, w - 20), y: rng.range(20, h - 20), kind: HIT_POISON });
    clusters = cl;
  }
  let weak: number[] | undefined;
  if (regime === "predation") {
    weak = [];
    for (let k = 0; k < crowd; k++) if (rng.next() < PREDATION.lowShare) weak.push(k);
  }
  let prey: number[] | undefined, decoys: number[] | undefined;
  if (regime === "hunt") { // drawn last, so nothing above changes; at least 2 bodies stay real
    prey = []; decoys = [];
    for (let k = 0; k < crowd; k++) { const u = rng.next(); if (u < HUNT.preyShare) prey.push(k); else if (u < HUNT.preyShare + HUNT.decoyShare) decoys.push(k); }
    while (prey.length + decoys.length > crowd - 2) (decoys.length ? decoys : prey).pop();
  }
  const clusterSize = s.raid ? rng.int(s.raid[1] - s.raid[0] + 1) + s.raid[0] : 0;
  return { regime, seed, size, crowd, seconds, energy, rho, food, regrow, poison, patch, items, placement: { mode: s.mode, clusterSize: Math.min(clusterSize, crowd - 1), clusterRadius: 60 },
    ...(weak ? { weak, lowEnergy: Math.round(energy * PREDATION.lowEnergyShare) } : {}), ...(prey ? { prey, decoys } : {}), ...(start ? { start } : {}), ...(clusters ? { clusters } : {}) };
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
  const mid = (): Spot => {
    const a = rng.next() * 2 * Math.PI, d = SEARCH.startRadius * Math.sqrt(rng.next()), c = w.start ?? { x: W / 2, y: H / 2 };
    return { x: Math.min(W - r, Math.max(r, c.x + d * Math.cos(a))), y: Math.min(H - r, Math.max(r, c.y + d * Math.sin(a))), heading: rng.next() * 2 * Math.PI };
  };
  const offCluster = (): Spot => { // roam: a spot clear of every cluster by 30 units, so a still body eats nothing and the first food must be found
    for (let t = 0; t < 50; t++) {
      const p = uni();
      if (w.clusters!.every((c) => Math.hypot(c.x - p.x, c.y - p.y) >= c.r + 30)) return p;
    }
    return uni();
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
      else if (mode === "start") out.push(mid());
      else if (mode === "clusters") out.push(offCluster());
      else if (mode === "raid" && ((sizes.length > 1 && g === sizes.length - 1) || (sizes.length === 1 && k >= n - w.placement.clusterSize))) out.push(cluster());
      else out.push(uni());
    }
    return out;
  });
}

// Start energy of body k: E0, or lowEnergy for the weak bodies of a predation draw.
export const startEnergy = (w: WorldDraw, k: number): number => (w.weak?.includes(k) ? w.lowEnergy! : w.energy);

// The hunt dummies of a draw as body indices (below crowd, which a run may override) with their start energy, prey first, keeping at least 2 real bodies.
export const dummiesOf = (w: WorldDraw): { k: number; energy: number }[] => {
  const r = w.huntRange;
  const rng = r ? createRng(deriveSeed(w.seed, 0x6b17)) : null; // one stream over prey then decoys, so a dummy's energy is fixed by the seed
  const energy = (fixed: number, range: [number, number] | undefined): number => (rng ? rng.range(range![0], range![1]) : fixed);
  return [...(w.prey ?? []).map((k) => ({ k, energy: energy(HUNT.preyEnergy, r?.prey) })), ...(w.decoys ?? []).map((k) => ({ k, energy: energy(HUNT.decoyEnergy, r?.decoy) }))].filter((d) => d.k < w.crowd).slice(0, Math.max(0, w.crowd - 2));
};

// A group to play: the league member (name), its learner (plan and genome; a learning group's genome is replaced by its policy's theta),
// and the policy index it trains (null for a frozen member).
export interface GroupSpec extends CrowdGroup { learner: Learner }

// The CrowdWorld of a draw (crowdRollout.ts): groups' counts must sum to w.crowd minus the hunt dummies (all of w.crowd otherwise). Bodies are in group order, placed by placeGroups.
// Hunt dummies follow as one last frozen group named DUMMY (zero genome, no upkeep): selfPlay keeps it out of every statistic and league row.
export const DUMMY = "dummy";
export function buildWorld(w: WorldDraw, groups: readonly GroupSpec[]): CrowdWorld {
  const config = configFor(w);
  const dummies = dummiesOf(w);
  const spots = placeGroups(w, [...groups.map((g) => g.count), ...(dummies.length ? [dummies.length] : [])]);
  const hue = speciesList(config)[0]!.hue;
  const cast: CastMember[] = groups.flatMap((g, i) => spots[i]!.map((s) => ({ species: 0, plan: g.learner.plan, genome: g.learner.genome, x: s.x, y: s.y, heading: s.heading, hue: i === 0 ? 48 : hue < 0 ? 205 : hue, energy: 0 }))).map((m, k) => ({ ...m, energy: startEnergy(w, k) }));
  if (dummies.length) {
    const { plan, genome } = groups[0]!.learner;
    cast.push(...spots[groups.length]!.map((s, j) => ({ species: 0, plan, genome: new Float32Array(genome.length), x: s.x, y: s.y, heading: s.heading, hue: hue < 0 ? 205 : hue, energy: dummies[j]!.energy, upkeep: 0 })));
  }
  return { config, cast, ...(w.items ? { items: w.items } : {}), seconds: w.seconds, groups: [...groups.map(({ name, count, policy }) => ({ name, count, policy })), ...(dummies.length ? [{ name: DUMMY, count: dummies.length, policy: null }] : [])] };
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

export interface PlayResult { lived: number[]; dead: number; kills: number; food: number } // food: items eaten per body // lived share of T per body

// Plays one drawn world with the given learner per body (round robin from `bodies`); group sizes are all one group.
export function playWorld(w: WorldDraw, bodies: readonly Learner[], kernels?: SenseKernels): PlayResult {
  const config = configFor(w);
  const spots = placeGroups(w, [w.crowd])[0]!;
  const hue = speciesList(config)[0]!.hue;
  const dummy = new Map(dummiesOf(w).map((d) => [d.k, d.energy]));
  let real = 0; // real bodies take `bodies` round robin by their own count, so hunt dummies do not shift the mix
  const cast: CastMember[] = spots.map((s, k) => {
    const d = dummy.get(k);
    const b = bodies[(d === undefined ? real++ : 0) % bodies.length]!;
    return { species: 0, plan: b.plan, genome: d === undefined ? b.genome : new Float32Array(b.genome.length), x: s.x, y: s.y, heading: s.heading, hue: hue < 0 ? 205 : hue, energy: d ?? startEnergy(w, k), ...(d === undefined ? {} : { upkeep: 0 }) };
  });
  const k = kernels ?? (config.eco.wasm ? SenseKernels.create(config) : null) ?? undefined;
  const eco = new Ecosystem(config, null, { cast, items: w.items ?? undefined, kernels: k });
  const ticks = Math.round(w.seconds / config.dt);
  const diedAt = new Array<number>(w.crowd).fill(ticks);
  let tick = 0;
  let eaten = 0;
  eco.onDeath = (m) => { if (m.id < w.crowd && !dummy.has(m.id)) { diedAt[m.id] = tick; eaten += m.eaten; } };
  for (let t = 0; t < ticks; t++) { tick = t + 1; eco.step(); }
  for (const m of eco.members) if (m.id < w.crowd && !dummy.has(m.id)) eaten += m.eaten;
  const liveDied = diedAt.filter((_, i) => !dummy.has(i)); // a dummy killed in play keeps diedAt = ticks: it is left out of every stat
  return { lived: liveDied.map((d) => d / ticks), dead: liveDied.filter((d) => d < ticks).length / liveDied.length, kills: eco.kills, food: eaten / liveDied.length };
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
