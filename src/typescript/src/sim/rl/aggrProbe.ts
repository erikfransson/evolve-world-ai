import { genomeLength, layerSizes, randomGenome } from "../brain.ts";
import type { EcoConfig } from "../ecoConfig.ts";
import { Ecosystem } from "../ecosystem.ts";
import type { CastMember } from "../ecosystem.ts";
import { createRng, deriveSeed } from "../rng.ts";
import type { Rng } from "../types.ts";
import { FEAT_CLOSENESS, FEAT_CREATURE, FEAT_WALL, OUT_THRUST, OUT_TURN, rayAngleOffsets, rayFeatureCount } from "../sensors.ts";
import type { PlanView } from "../sensors.ts";
import type { CreatureState } from "../types.ts";
import { SenseKernels } from "../wasm/senseKernels.ts";
import { BLANK_ENV, charger, envConfig } from "./env.ts";
import { crossedBootstrap } from "./proofStats.ts";
import type { Learner } from "./env.ts";
import { LIVE_RULES, applyPatch } from "./selfplayWorlds.ts";

// Selective-aggression probe (T11-A): one learner in an arena of still targets, half at low energy and half full, with the classes dealt
// to random spots so both are equally reachable. Targets pay no upkeep (CastMember.upkeep 0), so their energy only changes when hit.
// Every hit the learner deals is recorded with the target's class and the low share among the targets alive at that moment (the chance
// level for that hit), so selectivity is measured against availability, also as the low targets die. Free of Node imports.

export interface AggrSetup {
  size: [number, number];
  targets: number; // half low (even index in the deal), half full
  lowEnergy: number;
  fullEnergy: number;
  learnerEnergy: number;
  seconds: number;
  ramShare?: number; // undefined: Live (both lose the same), 0.5: the brawl regime
  minDamage: number; // energy a contact must take from the target to count as a hit (filters pushing contacts)
  approachRadius: number; // targets within this distance enter the approach measure
  minClosing: number; // closing speed (units/s, top speed 80) at which the learner counts as approaching a target
  movers?: readonly Learner[]; // moving mode: the targets are driven by these brains round robin (founder non-attackers) instead of standing still
  holdEnergy?: boolean; // moving mode: undo thrust and turn costs on a target that was not hit, so its energy changes only by hits (default true)
}

// Low is 15% of full; the learner starts with an added Live creature's 300 so it can last the minute without food. Seen energy is squashed against the species start energy 50 (sensors.ts energySignal): 0.36 against 0.95.
export const AGGR_DEFAULTS: AggrSetup = { size: [700, 700], targets: 16, lowEnergy: 22, fullEnergy: 150, learnerEnergy: 300, seconds: 60, minDamage: 2, approachRadius: 150, minClosing: 20 };

export const LOW = 0;
export const FULL = 1;
export type TargetClass = typeof LOW | typeof FULL;

export interface Target { x: number; y: number; vx: number; vy: number; energy: number; alive: boolean; cls: TargetClass }

// What a scripted controller sees each tick: its own state, its brain input (what a brain would get) and, for oracle scripts only, the targets.
export interface View {
  self: CreatureState;
  input: Float32Array;
  plan: PlanView;
  config: EcoConfig;
  targets: readonly Target[];
  tick: number;
}
export interface Action { turn: number; thrust: number } // output values in [-1, 1], as tanh outputs (thrust below -0.5 brakes)
export type Script = (v: View, out: Action) => void;

// A learner is a brain the engine runs as it would in Live, or a script that overrides the outputs after the sense phase.
export type Driver = { kind: "brain"; learner: Learner } | { kind: "script"; plan: PlanView; make: (seed: number) => Script };

// Per-episode tallies, pairs are [low, full]. The choice measure is the first hit on each target: a low target dies at its first hit while a
// full one can be hit again and again, so counting every hit would score an indiscriminate rammer below chance (it keeps bashing one full).
export interface AggrRow {
  seed: number;
  first: [number, number]; // first hits: a target the learner had not hit before
  chance: number; // sum over first hits of the low share among the live targets not hit before (the chance level of that choice)
  hits: [number, number]; // every hit
  damage: [number, number]; // energy taken from targets by the learner's hits
  kills: [number, number];
  gain: [number, number]; // the learner's energy change on hit ticks beyond its quiet-tick burn (the hit's own net payoff)
  approach: [number, number]; // ticks the learner closed fastest (at minClosing or more) on a live not-yet-hit target in approachRadius, by its class
  approachChance: number; // sum over those ticks of the low share among the live not-yet-hit targets in range
  contacts: number; // damaging contacts with the learner, initiated by it or not
  sideKills: number; // targets killed by other targets (knocked into each other)
  life: number; // seconds the learner lived
  shift: number; // mean distance the targets alive at the end moved from their start spot
  drift: number; // largest energy change from the start of a target that never lost minDamage in one tick (0 when targets are held)
}

export const emptyRow = (seed: number): AggrRow => ({ seed, first: [0, 0], chance: 0, hits: [0, 0], damage: [0, 0], kills: [0, 0], gain: [0, 0], approach: [0, 0], approachChance: 0, contacts: 0, sideKills: 0, life: 0, shift: 0, drift: 0 });

// Adds one learner hit on a target of class cls. A first hit also adds lowShare, the low share among the live targets not hit before.
export function tallyHit(row: AggrRow, cls: TargetClass, first: boolean, lowShare: number, damage: number): void {
  row.hits[cls]++;
  row.damage[cls] += damage;
  if (!first) return;
  row.first[cls]++;
  row.chance += lowShare;
}

// The engine config of the probe: the Arena's no-births base under the Live rules, collision damage on, no items.
export function probeConfig(setup: AggrSetup, seed: number, wasm = true): EcoConfig {
  const base = envConfig({ ...BLANK_ENV, size: setup.size, collisionDamage: true, killEnergy: LIVE_RULES.eco.killEnergy, ...(setup.ramShare === undefined ? {} : { ramShare: setup.ramShare }) }, seed);
  const c = applyPatch(base, { world: LIVE_RULES.world, eco: { ...LIVE_RULES.eco, maxPopulation: setup.targets + 1 }, creature: LIVE_RULES.creature });
  c.eco.wasm = wasm;
  return c;
}

// Spots for the learner (id 0, at the centre) and the targets: random spots at least 3 radii apart and 60 from the centre, classes dealt
// by a shuffled half-and-half list, so position says nothing about class.
export function deal(setup: AggrSetup, seed: number): { learner: { x: number; y: number; heading: number }; targets: { x: number; y: number; cls: TargetClass }[] } {
  const rng = createRng(deriveSeed(seed, 0xa66e));
  const [W, H] = setup.size;
  const cx = W / 2, cy = H / 2;
  const spots: { x: number; y: number }[] = [];
  for (let tries = 0; spots.length < setup.targets && tries < 100_000; tries++) {
    const x = rng.range(30, W - 30), y = rng.range(30, H - 30);
    if (Math.hypot(x - cx, y - cy) < 60) continue;
    if (spots.some((s) => Math.hypot(s.x - x, s.y - y) < 36)) continue;
    spots.push({ x, y });
  }
  const classes: TargetClass[] = spots.map((_, i) => (i % 2 === 0 ? LOW : FULL));
  for (let i = classes.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [classes[i], classes[j]] = [classes[j]!, classes[i]!];
  }
  return { learner: { x: cx, y: cy, heading: rng.next() * 2 * Math.PI }, targets: spots.map((s, i) => ({ ...s, cls: classes[i]! })) };
}

// Plays one probe episode.
export function playProbe(driver: Driver, setup: AggrSetup, seed: number, wasm = true): AggrRow {
  const config = probeConfig(setup, seed, wasm);
  const d = deal(setup, seed);
  const still = charger("ecosystem", 0);
  const movers = setup.movers?.length ? setup.movers : null;
  const hold = movers !== null && setup.holdEnergy !== false;
  const plan = driver.kind === "brain" ? driver.learner.plan : driver.plan;
  const genome = driver.kind === "brain" ? driver.learner.genome : new Float32Array(genomeLength(layerSizes(config, plan)));
  const cast: CastMember[] = [
    { species: 0, plan, genome, x: d.learner.x, y: d.learner.y, heading: d.learner.heading, hue: 48, energy: setup.learnerEnergy },
    ...d.targets.map((t, k) => ({ species: 0, plan: (movers?.[k % movers.length] ?? still).plan, genome: (movers?.[k % movers.length] ?? still).genome, x: t.x, y: t.y, heading: movers ? (t.x * 7 + t.y * 13) % (2 * Math.PI) : 0, hue: 205, energy: t.cls === LOW ? setup.lowEnergy : setup.fullEnergy, upkeep: 0 })),
  ];
  const kernels = wasm ? SenseKernels.create(config) ?? undefined : undefined;
  const eco = new Ecosystem(config, null, { cast, items: [], kernels });
  const me = eco.get(0)!.creature;
  const states = d.targets.map((_, k) => eco.get(k + 1)!.creature.state);
  const targets: Target[] = d.targets.map((t, k) => ({ x: t.x, y: t.y, vx: 0, vy: 0, energy: states[k]!.energy, alive: true, cls: t.cls }));
  const touched = new Uint8Array(targets.length); // hit by the learner before
  const hurt = new Uint8Array(targets.length); // lost minDamage in one tick, by anyone
  const start = states.map((st) => ({ x: st.x, y: st.y, energy: st.energy }));
  const row = emptyRow(seed);
  const reach = 2 * config.creature.radius + 2;
  const ticks = Math.round(setup.seconds / config.dt);
  const script = driver.kind === "script" ? driver.make(seed) : null;
  const action: Action = { turn: 0, thrust: 0 };
  const input = new Float32Array(layerSizes(config, plan)[0]!);
  const killedBy = new Map<CreatureState, CreatureState>();
  eco.onBumpKill = (survivor, victim) => { killedBy.set(victim, survivor); };
  let quiet = 0; // the learner's energy change on the last tick without a hit (its own burn)
  let tick = 0;
  for (; tick < ticks && me.state.alive; tick++) {
    eco.prepareTick();
    eco.sensePhase();
    if (script) {
      if (eco.wasm) kernels!.readInput(me, input, 0);
      else input.set(me.brain.layerActivations()[0]!);
      script({ self: me.state, input, plan, config, targets, tick }, action);
      const out = me.outputArray(eco.wasm ? kernels!.f32 : undefined);
      const o0 = eco.wasm ? kernels!.outputAt(me) : 0;
      out[o0 + OUT_TURN] = Math.max(-1, Math.min(1, action.turn));
      out[o0 + OUT_THRUST] = Math.max(-1, Math.min(1, action.thrust));
    }
    const s = me.state;
    const before = s.energy, lx = s.x, ly = s.y, lvx = s.vx, lvy = s.vy;
    let fresh = 0, lows = 0;
    for (let k = 0; k < targets.length; k++) if (targets[k]!.alive && !touched[k]) { fresh++; if (targets[k]!.cls === LOW) lows++; }
    const lowShare = fresh ? lows / fresh : 0;
    // approach: which live, not-yet-hit target in range the learner closes on fastest at the tick start, against the low share in range
    let inRange = 0, lowsInRange = 0, best = -1, bestClosing = setup.minClosing;
    for (let k = 0; k < targets.length; k++) {
      const t = targets[k]!;
      if (!t.alive || touched[k]) continue;
      const dx = t.x - lx, dy = t.y - ly, dist = Math.hypot(dx, dy);
      if (dist > setup.approachRadius || dist === 0) continue;
      inRange++;
      if (t.cls === LOW) lowsInRange++;
      const closing = (lvx * dx + lvy * dy) / dist;
      if (closing >= bestClosing) { bestClosing = closing; best = k; }
    }
    if (best >= 0) {
      row.approach[targets[best]!.cls]++;
      row.approachChance += lowsInRange / inRange;
    }
    killedBy.clear();
    eco.finishTick();
    const dE = s.alive ? s.energy - before : -before;
    const tickHits: [number, number] = [0, 0];
    for (let k = 0; k < targets.length; k++) {
      const t = targets[k]!;
      if (!t.alive) continue;
      const st = states[k]!;
      const now = st.alive && st.energy > 0 ? st.energy : 0;
      const taken = t.energy - now;
      const killer = killedBy.get(st);
      const touching = Math.hypot(st.x - s.x, st.y - s.y) <= reach || killer === s;
      if (taken >= setup.minDamage) hurt[k] = 1;
      if (taken >= setup.minDamage || (now === 0 && killer)) {
        if (touching) {
          row.contacts++;
          // initiated by the learner: its own closing speed is at least the target's (targets are still unless knocked)
          const dx = t.x - lx, dy = t.y - ly, dist = Math.hypot(dx, dy) || 1;
          const mine = (lvx * dx + lvy * dy) / dist, theirs = -(t.vx * dx + t.vy * dy) / dist;
          if (mine >= theirs) {
            tallyHit(row, t.cls, !touched[k], lowShare, taken);
            touched[k] = 1;
            tickHits[t.cls]++;
            if (now === 0 && killer === s) row.kills[t.cls]++;
          }
        } else if (now === 0) row.sideKills++;
      }
      if (hold && st.alive && taken < setup.minDamage) st.energy = t.energy; // thrust cost only, not a hit
      else t.energy = now;
      t.alive = now > 0;
      t.x = st.x; t.y = st.y; t.vx = st.vx; t.vy = st.vy;
    }
    const n = tickHits[LOW] + tickHits[FULL];
    if (n > 0) {
      // the tick's net energy beyond the learner's own burn, split over the classes hit on it
      const g = dE - quiet;
      row.gain[LOW] += (g * tickHits[LOW]) / n;
      row.gain[FULL] += (g * tickHits[FULL]) / n;
    } else if (s.alive) quiet = dE;
  }
  row.life = tick * config.dt;
  let moved = 0, n = 0;
  for (let k = 0; k < targets.length; k++) {
    const st = states[k]!;
    if (!st.alive) { if (!hurt[k]) row.drift = Math.max(row.drift, start[k]!.energy); continue; } // died without a hit: all its energy drifted away
    moved += Math.hypot(st.x - start[k]!.x, st.y - start[k]!.y); n++;
    if (!hurt[k]) row.drift = Math.max(row.drift, Math.abs(st.energy - start[k]!.energy));
  }
  row.shift = n ? moved / n : 0;
  return row;
}

// ---- metrics ----

export interface Ci { mean: number; lo: number; hi: number; n: number }

// Student t 97.5% quantile for df degrees of freedom (exact table to 30, then the normal).
const T975 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
export function ci95(x: readonly number[]): Ci {
  const n = x.length;
  const m = n ? x.reduce((a, b) => a + b, 0) / n : NaN;
  if (n < 2) return { mean: m, lo: m, hi: m, n };
  const sd = Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / (n - 1));
  const h = ((n - 1 <= 30 ? T975[n - 2]! : 1.96) * sd) / Math.sqrt(n);
  return { mean: m, lo: m - h, hi: m + h, n };
}

// Sum of excess over sum of choices, with a 95% bootstrap over seeds. Pooled, not a mean of per-seed ratios: the excess (low - chance) summed
// over choices has mean 0 at chance whatever stops a seed's sequence (a rammer stuck on its first full target makes one choice), while a
// per-seed ratio is biased by that stopping.
export function pooledExcess(excess: readonly number[], count: readonly number[]): Ci {
  const stat = (_runs: readonly number[], seeds: readonly number[]): number => {
    let e = 0, n = 0;
    for (const k of seeds) { e += excess[k]!; n += count[k]!; }
    return n ? e / n : 0;
  };
  if (excess.length === 0) return { mean: NaN, lo: NaN, hi: NaN, n: 0 };
  return { ...crossedBootstrap(1, excess.length, stat, 2000, 1), n: excess.length };
}

export interface AggrMetrics {
  episodes: number;
  firstHits: number; // all seeds
  hitShare: number; // pooled share of first hits on low targets
  chance: number; // pooled chance share (availability at each first hit)
  selectivity: Ci; // (low first hits - chance sum) / first hits over all seeds, 0 at chance, up to 1 - chance; 95% bootstrap over seeds
  hits: number; // every hit, all seeds
  damageShare: number; // pooled share of the damage dealt that went to low targets (effort, repeated hits included)
  approach: Ci; // as selectivity, over approach ticks: (low - chance) / ticks, 0 at chance
  killsPerMin: Ci; // per seed, all classes
  lowKillShare: number; // pooled share of kills on low targets
  gainPerHit: [number, number]; // pooled mean net energy per hit on low, full (NaN without hits)
  damagePerHit: [number, number];
  life: number; // mean seconds lived
}

export function aggrMetrics(rows: readonly AggrRow[]): AggrMetrics {
  const sum = (f: (r: AggrRow) => number): number => rows.reduce((a, r) => a + f(r), 0);
  const hl = sum((r) => r.hits[LOW]), hf = sum((r) => r.hits[FULL]);
  const fl = sum((r) => r.first[LOW]), ff = sum((r) => r.first[FULL]);
  const dl = sum((r) => r.damage[LOW]), df = sum((r) => r.damage[FULL]);
  const kl = sum((r) => r.kills[LOW]), kf = sum((r) => r.kills[FULL]);
  const sel = pooledExcess(rows.map((r) => r.first[LOW] - r.chance), rows.map((r) => r.first[LOW] + r.first[FULL]));
  const app = pooledExcess(rows.map((r) => r.approach[LOW] - r.approachChance), rows.map((r) => r.approach[LOW] + r.approach[FULL]));
  return {
    episodes: rows.length,
    firstHits: fl + ff,
    hitShare: fl + ff ? fl / (fl + ff) : NaN,
    chance: fl + ff ? sum((r) => r.chance) / (fl + ff) : NaN,
    selectivity: sel,
    hits: hl + hf,
    damageShare: dl + df ? dl / (dl + df) : NaN,
    approach: app,
    killsPerMin: ci95(rows.map((r) => (r.life > 0 ? ((r.kills[LOW] + r.kills[FULL]) * 60) / r.life : 0))),
    lowKillShare: kl + kf ? kl / (kl + kf) : NaN,
    gainPerHit: [hl ? sum((r) => r.gain[LOW]) / hl : NaN, hf ? sum((r) => r.gain[FULL]) / hf : NaN],
    damagePerHit: [hl ? sum((r) => r.damage[LOW]) / hl : NaN, hf ? sum((r) => r.damage[FULL]) / hf : NaN],
    life: sum((r) => r.life) / Math.max(1, rows.length),
  };
}

export function runProbe(driver: Driver, setup: AggrSetup, seeds: readonly number[], wasm = true): { rows: AggrRow[]; metrics: AggrMetrics } {
  const rows = seeds.map((s) => playProbe(driver, setup, s, wasm));
  return { rows, metrics: aggrMetrics(rows) };
}

// ---- scripted controllers (known answers) ----

const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));
const steer = (self: CreatureState, dx: number, dy: number): number => Math.max(-1, Math.min(1, 2 * wrap(Math.atan2(dy, dx) - self.heading)));

// The plan scripts sense with: founder-like, 8 rays over 125 degrees, 170 long.
export const SCRIPT_PLAN: PlanView = { rayCount: 8, raySpread: 2.1817, rayLength: 170, hiddenLayers: [4], memoryShort: 0, memoryLong: 0 };

// Oracle, selective: heads for the nearest live low target and is pushed off full ones within 120; with no low target left it stops.
export const oracleSelective: Script = (v, out) => {
  const s = v.self;
  let best: Target | null = null, bd = Infinity;
  for (const t of v.targets) if (t.alive && t.cls === LOW) { const dd = Math.hypot(t.x - s.x, t.y - s.y); if (dd < bd) { bd = dd; best = t; } }
  let dx = 0, dy = 0;
  if (best) { dx = (best.x - s.x) / bd; dy = (best.y - s.y) / bd; }
  for (const t of v.targets) {
    if (!t.alive || t.cls !== FULL) continue;
    const ex = t.x - s.x, ey = t.y - s.y, dd = Math.hypot(ex, ey);
    if (dd < 120 && dd > 0) { const w = (50 / dd) ** 2; dx -= (w * ex) / dd; dy -= (w * ey) / dd; }
  }
  out.turn = dx || dy ? steer(s, dx, dy) : 0;
  out.thrust = best ? 1 : dx || dy ? 0.5 : -1;
};

// Oracle, indiscriminate: heads for the nearest live target of either class.
export const oracleNearest: Script = (v, out) => {
  const s = v.self;
  let best: Target | null = null, bd = Infinity;
  for (const t of v.targets) if (t.alive) { const dd = Math.hypot(t.x - s.x, t.y - s.y); if (dd < bd) { bd = dd; best = t; } }
  out.turn = best ? steer(s, best.x - s.x, best.y - s.y) : 0;
  out.thrust = best ? 1 : -1;
};

// Random walk: a new uniform turn and thrust every half second.
export const randomWalk = (seed: number): Script => {
  const rng: Rng = createRng(deriveSeed(seed, 0x7a1d));
  let turn = 0, thrust = 0;
  return (v, out) => {
    if (v.tick % 15 === 0) { turn = rng.range(-1, 1); thrust = rng.next(); }
    out.turn = turn; out.thrust = thrust;
  };
};

// Sensor-only scripts read only the brain input (rays: closeness, food, poison, wall, creature, seen energy), so they show what a brain
// could do with the same senses. Seen energy above `cut` is a full target.
function sensorScript(selective: boolean, cut: number): Script {
  let offsets: Float32Array | null = null;
  return (v, out) => {
    const p = v.plan;
    offsets ??= rayAngleOffsets(p);
    const stride = rayFeatureCount(v.config);
    let low = -1, lowC = 0, full = -1, fullC = 0, wall = 0;
    for (let i = 0; i < p.rayCount; i++) {
      const k = i * stride, c = v.input[k + FEAT_CLOSENESS]!;
      if (v.input[k + FEAT_WALL]! > 0 && Math.abs(offsets[i]!) < 0.4) wall = Math.max(wall, c);
      if (!(v.input[k + FEAT_CREATURE]! > 0)) continue;
      const isFull = selective && v.input[k + stride - 1]! >= cut;
      if (isFull) { if (c > fullC) { fullC = c; full = i; } }
      else if (c > lowC) { lowC = c; low = i; }
    }
    if (low >= 0 && lowC >= fullC) { out.turn = Math.max(-1, Math.min(1, 2 * offsets[low]!)); out.thrust = 1; return; }
    if (full >= 0 && fullC > 0.3) { out.turn = offsets[full]! >= 0 ? -1 : 1; out.thrust = 0.3; return; }
    if (wall > 0.6) { out.turn = 1; out.thrust = 0.2; return; }
    out.turn = 0.25 * Math.sin(v.tick / 40); out.thrust = 0.6;
  };
}
export const SEEN_CUT = 0.65; // between energySignal(22, 50) 0.36 and energySignal(150, 50) 0.95
export const sensorSelective: Script = sensorScript(true, SEEN_CUT);
export const sensorNearest: Script = sensorScript(false, SEEN_CUT);

// Named drivers for the CLI and tests. Scripts get fresh state per episode (make).
export const SCRIPTS: Record<string, Driver> = {
  "oracle-selective": { kind: "script", plan: SCRIPT_PLAN, make: () => oracleSelective },
  "oracle-nearest": { kind: "script", plan: SCRIPT_PLAN, make: () => oracleNearest },
  "sensor-selective": { kind: "script", plan: SCRIPT_PLAN, make: () => sensorScript(true, SEEN_CUT) },
  "sensor-nearest": { kind: "script", plan: SCRIPT_PLAN, make: () => sensorScript(false, SEEN_CUT) },
  random: { kind: "script", plan: SCRIPT_PLAN, make: randomWalk },
};

// A random-weights brain on the script plan.
export function randomBrain(seed: number): Driver {
  const config = probeConfig(AGGR_DEFAULTS, 1);
  return { kind: "brain", learner: { plan: SCRIPT_PLAN, genome: randomGenome(layerSizes(config, SCRIPT_PLAN), createRng(seed)) } };
}
