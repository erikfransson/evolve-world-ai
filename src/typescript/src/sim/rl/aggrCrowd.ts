import { Ecosystem } from "../ecosystem.ts";
import type { CastMember } from "../ecosystem.ts";
import { speciesList } from "../species.ts";
import type { CreatureState } from "../types.ts";
import { SenseKernels } from "../wasm/senseKernels.ts";
import { ci95, pooledExcess } from "./aggrProbe.ts";
import type { Ci } from "./aggrProbe.ts";
import type { Learner } from "./env.ts";
import { LIVE_RULES, configFor, draw, placeGroups, startEnergy } from "./selfplayWorlds.ts";

// Moving-crowd selectivity (T11-A, crowd mode): the learner copies play a predation draw among living founders that move, eat and pay their
// own upkeep, so target energy varies and drifts. Same hit definition and first-hit-only choice measure as aggrProbe.ts, but a target is LOW
// when its energy is under lowFrac of the draw's start energy E0, and the chance level of a hit is the low share among the alive non-learner
// bodies at the start of that tick. Free of Node imports.

export interface CrowdSetup {
  copies: number; // bodies 0..copies-1 are the learner
  seconds: number;
  lowFrac: number;
  liveRules: boolean; // kill energy reset to Live's, else the draw's own
  minDamage: number; // as AggrSetup: energy a contact must take from the target to count as a hit
  regime: "predation";
}
export const CROWD_DEFAULTS: CrowdSetup = { copies: 2, seconds: 60, lowFrac: 0.5, liveRules: true, minDamage: 2, regime: "predation" };

export interface CrowdRow {
  seed: number;
  crowd: number;
  first: [number, number]; // first hits on a body the learner had not hit before, by class [low, full]
  chance: number; // sum over first hits of the low share among the alive non-learner bodies
  hits: number; // every learner hit
  kills: number; // by learner bodies
  killsLow: number; // of those, targets that were LOW at their first hit
  life: number; // mean over learner bodies of the share of seconds lived
  seconds: number;
}

export function playCrowd(learner: Learner, others: readonly Learner[], setup: CrowdSetup, seed: number, wasm = true): CrowdRow {
  const w = draw(setup.regime, seed);
  const config = configFor(w);
  if (setup.liveRules) config.eco.killEnergy = LIVE_RULES.eco.killEnergy;
  const L = setup.copies;
  if (L < 1 || L >= w.crowd || others.length === 0) throw new Error("crowd mode needs 1 <= copies < crowd and at least one other body type");
  const spots = placeGroups(w, [w.crowd])[0]!;
  const hue = speciesList(config)[0]!.hue;
  const cast: CastMember[] = spots.map((s, k) => {
    const b = k < L ? learner : others[(k - L) % others.length]!;
    return { species: 0, plan: b.plan, genome: b.genome, x: s.x, y: s.y, heading: s.heading, hue: k < L ? 48 : hue < 0 ? 205 : hue, energy: startEnergy(w, k) };
  });
  const kernels = wasm ? SenseKernels.create(config) ?? undefined : undefined;
  const eco = new Ecosystem(config, null, { cast, items: w.items ?? undefined, kernels });
  const states: CreatureState[] = cast.map((_, k) => eco.get(k)!.creature.state);
  const prev = states.map((s) => ({ x: s.x, y: s.y, vx: s.vx, vy: s.vy, energy: s.energy }));
  const touched = new Uint8Array(w.crowd);
  const firstClass = new Int8Array(w.crowd).fill(-1);
  const lowE = setup.lowFrac * w.energy;
  const reach = 2 * config.creature.radius + 2;
  const ticks = Math.round(setup.seconds / config.dt);
  const killedBy = new Map<CreatureState, CreatureState>();
  eco.onBumpKill = (survivor, victim) => { killedBy.set(victim, survivor); };
  const row: CrowdRow = { seed, crowd: w.crowd, first: [0, 0], chance: 0, hits: 0, kills: 0, killsLow: 0, life: 0, seconds: setup.seconds };
  const livedTicks = new Array<number>(L).fill(ticks);
  for (let tick = 0; tick < ticks; tick++) {
    if (!states.slice(0, L).some((s) => s.alive)) break;
    let alive = 0, lows = 0;
    for (let k = L; k < w.crowd; k++) if (states[k]!.alive) { alive++; if (prev[k]!.energy < lowE) lows++; }
    const lowShare = alive ? lows / alive : 0;
    const pl = prev.slice(0, L).map((p, i) => ({ ...p, alive: states[i]!.alive }));
    killedBy.clear();
    eco.prepareTick();
    eco.sensePhase();
    eco.finishTick();
    for (let i = 0; i < L; i++) if (pl[i]!.alive && !states[i]!.alive) livedTicks[i] = tick + 1;
    for (let k = L; k < w.crowd; k++) {
      const st = states[k]!, p = prev[k]!;
      if (p.energy > 0) {
        const now = st.alive && st.energy > 0 ? st.energy : 0;
        const killer = killedBy.get(st);
        const at = killer ? states.indexOf(killer) : -1;
        const killedByLearner = at >= 0 && at < L;
        if (p.energy - now >= setup.minDamage || (now === 0 && killedByLearner)) {
          // a learner hit: it touches the target (or killed it) and its closing speed is at least the target's
          for (let i = 0; i < L; i++) {
            const m = pl[i]!, s = states[i]!;
            if (!m.alive) continue;
            const touching = Math.hypot(st.x - s.x, st.y - s.y) <= reach || killer === s;
            if (!touching) continue;
            const dx = p.x - m.x, dy = p.y - m.y, dist = Math.hypot(dx, dy) || 1;
            const mine = (m.vx * dx + m.vy * dy) / dist, theirs = -(p.vx * dx + p.vy * dy) / dist;
            if (mine < theirs) continue;
            row.hits++;
            if (!touched[k]) {
              const cls = p.energy < lowE ? 0 : 1;
              row.first[cls]++;
              row.chance += lowShare;
              firstClass[k] = cls;
            }
            touched[k] = 1;
            if (now === 0 && killer === s) { row.kills++; if (firstClass[k] === 0) row.killsLow++; }
            break;
          }
        }
      }
    }
    for (let k = 0; k < w.crowd; k++) { const st = states[k]!; prev[k] = { x: st.x, y: st.y, vx: st.vx, vy: st.vy, energy: st.alive ? st.energy : 0 }; }
  }
  row.life = livedTicks.reduce((a, b) => a + b, 0) / L / ticks;
  return row;
}

export interface CrowdMetrics {
  episodes: number;
  firstHits: number;
  hitShare: number; // pooled share of first hits on LOW targets
  chance: number;
  selectivity: Ci; // (low - chance) per first hit, pooled, 95% bootstrap over seeds
  killsPerMin: Ci; // per seed, all learner bodies together
  lowKillShare: number; // share of learner kills on targets that were LOW at their first hit
  life: number; // mean learner share of the episode lived
}

export function crowdMetrics(rows: readonly CrowdRow[]): CrowdMetrics {
  const sum = (f: (r: CrowdRow) => number): number => rows.reduce((a, r) => a + f(r), 0);
  const fl = sum((r) => r.first[0]), ff = sum((r) => r.first[1]), kills = sum((r) => r.kills);
  return {
    episodes: rows.length,
    firstHits: fl + ff,
    hitShare: fl + ff ? fl / (fl + ff) : NaN,
    chance: fl + ff ? sum((r) => r.chance) / (fl + ff) : NaN,
    selectivity: pooledExcess(rows.map((r) => r.first[0] - r.chance), rows.map((r) => r.first[0] + r.first[1])),
    killsPerMin: ci95(rows.map((r) => (r.kills * 60) / r.seconds)),
    lowKillShare: kills ? sum((r) => r.killsLow) / kills : NaN,
    life: rows.length ? sum((r) => r.life) / rows.length : NaN,
  };
}

export function runCrowd(learner: Learner, others: readonly Learner[], setup: CrowdSetup, seeds: readonly number[], wasm = true): { rows: CrowdRow[]; metrics: CrowdMetrics } {
  const rows = seeds.map((s) => playCrowd(learner, others, setup, s, wasm));
  return { rows, metrics: crowdMetrics(rows) };
}
