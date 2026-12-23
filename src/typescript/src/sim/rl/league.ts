// T11 league: members, frozen main snapshots, payoff EMA, PFSP opponent draw, exploiter reset, diagnostics, save/load.
// Pure: no I/O, no engine calls. Randomness comes only from the rng argument, so draws are deterministic.
// The exploiter is not wired up: no trainer sets its learner, so it never plays and x worlds never happen. Its member, counters and config stay so saved
// leagues and settings still load and compare, and drawWorld keeps its first rng draw so training stays byte-identical.
import type { Learner } from "./env.ts";
import type { BodyPlan } from "../sensors.ts";
import { checkPlan } from "./validate.ts";

export type Role = "main" | "exploiter" | "history" | "founder" | "evolved";
export type Rng = () => number; // uniform in [0, 1)

export interface LeagueConfig {
  snapshotEvery: number; // main updates between snapshots
  historyCap: number; // frozen main snapshots kept
  keepOldest: number; // oldest snapshots never dropped
  emaWorlds: number; // payoff EMA window in worlds that had both members
  exploiterResetEvery: number; // exploiter updates between resets
  exploiterWinLimit: number; // reset when win rate against main stays above this ...
  exploiterWinUpdates: number; // ... for this many exploiter updates
  xWorldShare: number; // share of worlds where exploiter and main train against each other
  selfShareMin: number; // main's share of bodies in a main world
  selfShareMax: number;
  maxGroups: number; // opponent groups per main world
  pfspShare: number; // per group: PFSP over history, founders, evolved (and exploiter)
  uniformHistoryShare: number; // per group: uniform over history; the rest is uniform over founders and evolved
  weightFloor: number; // keeps every PFSP weight above zero
}

export const DEFAULT_LEAGUE_CONFIG: LeagueConfig = {
  snapshotEvery: 250,
  historyCap: 8,
  keepOldest: 2,
  emaWorlds: 200,
  exploiterResetEvery: 1000,
  exploiterWinLimit: 0.7,
  exploiterWinUpdates: 200,
  xWorldShare: 0.25,
  selfShareMin: 0.4,
  selfShareMax: 0.5,
  maxGroups: 3,
  pfspShare: 0.6,
  uniformHistoryShare: 0.2,
  weightFloor: 1e-3,
};

export interface Member {
  id: string;
  role: Role;
  born: number; // main updates at creation (history), else 0
  learner: Learner | null; // main and exploiter may be null until set
}

export interface PairStat {
  w: number; // EMA share of (a body, b body) pairs where a outlived b, ties half
  n: number; // worlds that had both
}

export interface League {
  config: LeagueConfig;
  members: Member[];
  payoff: Map<string, PairStat>; // key "a\u0000b", both directions kept
  mainUpdates: number;
  exploiterUpdates: number; // since the last reset
  exploiterHighRun: number; // consecutive exploiter updates with win rate above the limit
  resets: number;
}

export interface BodyRow {
  member: string;
  life: number; // seconds alive (higher outlived lower)
}

export interface WorldDraw {
  kind: "x" | "main";
  opponents: string[]; // member ids, one per group (empty in an x world)
  selfShare: number; // main's share of bodies in a main world, 0.5 in an x world
}

const key = (a: string, b: string): string => `${a}\u0000${b}`;
const MAX_GENOME = 1_000_000;
const MAX_MEMBERS = 64;
const MAX_TOTAL_FLOATS = 4_000_000; // across all members on load

export function cloneLearner(l: Learner): Learner {
  return { plan: structuredClone(l.plan) as Learner["plan"], genome: new Float32Array(l.genome) };
}

export function createLeague(config: Partial<LeagueConfig> = {}): League {
  const c = { ...DEFAULT_LEAGUE_CONFIG, ...config };
  const err = configError(c);
  if (err) throw new Error(`league config: ${err}`);
  return {
    config: c,
    members: [
      { id: "main", role: "main", born: 0, learner: null },
      { id: "exploiter", role: "exploiter", born: 0, learner: null },
    ],
    payoff: new Map(),
    mainUpdates: 0,
    exploiterUpdates: 0,
    exploiterHighRun: 0,
    resets: 0,
  };
}

export const memberById = (l: League, id: string): Member | undefined => l.members.find((m) => m.id === id);
const byRole = (l: League, r: Role): Member[] => l.members.filter((m) => m.role === r);
export const historyIds = (l: League): string[] => byRole(l, "history").map((m) => m.id);

// Adds a read-only founder or evolved Live member.
export function addFixed(l: League, id: string, role: "founder" | "evolved", learner: Learner): void {
  if (memberById(l, id)) throw new Error(`league: duplicate member ${id}`);
  if (l.members.length >= MAX_MEMBERS) throw new Error("league: too many members");
  l.members.push({ id, role, born: 0, learner: cloneLearner(learner) });
}

export function setTrained(l: League, id: "main" | "exploiter", learner: Learner): void {
  (memberById(l, id) as Member).learner = cloneLearner(learner);
}

export const pairW = (l: League, a: string, b: string): number | null => l.payoff.get(key(a, b))?.w ?? null;

// Feeds one world's body rows. Every pair of different members present gets the share of body pairs where the first outlived the second.
export function recordWorld(l: League, rows: readonly BodyRow[]): void {
  const by = new Map<string, number[]>();
  for (const r of rows) {
    if (!Number.isFinite(r.life) || !memberById(l, r.member)) continue;
    const a = by.get(r.member);
    if (a) a.push(r.life);
    else by.set(r.member, [r.life]);
  }
  const ids = [...by.keys()];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const A = by.get(ids[i]) as number[];
      const B = by.get(ids[j]) as number[];
      let wins = 0;
      for (const x of A) for (const y of B) wins += x > y ? 1 : x === y ? 0.5 : 0;
      blend(l, ids[i], ids[j], wins / (A.length * B.length));
    }
  }
}

function blend(l: League, a: string, b: string, share: number): void {
  const old = l.payoff.get(key(a, b));
  const n = (old?.n ?? 0) + 1;
  const alpha = Math.max(1 / n, 1 / l.config.emaWorlds); // plain mean until the window fills
  const w = old ? old.w + alpha * (share - old.w) : share;
  l.payoff.set(key(a, b), { w, n });
  l.payoff.set(key(b, a), { w: 1 - w, n });
}

export interface UpdateEvents {
  snapshot: string | null; // id of the new frozen snapshot
  dropped: string | null; // id of the snapshot dropped to make room
  exploiterReset: "age" | "winrate" | null;
}

// Counts `count` updates of the main or the exploiter. `learner` is the trained policy after those updates.
export function recordUpdates(l: League, who: "main" | "exploiter", count: number, learner: Learner): UpdateEvents {
  if (!Number.isInteger(count) || count < 1) throw new Error(`league: count must be a positive integer, got ${count}`);
  if (!learner || !(learner.genome instanceof Float32Array)) throw new Error("league: recordUpdates needs a learner");
  const ev: UpdateEvents = { snapshot: null, dropped: null, exploiterReset: null };
  setTrained(l, who, learner);
  if (who === "main") {
    const before = Math.floor(l.mainUpdates / l.config.snapshotEvery);
    l.mainUpdates += count;
    if (Math.floor(l.mainUpdates / l.config.snapshotEvery) > before) {
      const s = snapshot(l);
      ev.snapshot = s.id;
      ev.dropped = s.dropped;
    }
    return ev;
  }
  l.exploiterUpdates += count;
  const w = pairW(l, "exploiter", "main");
  l.exploiterHighRun = w !== null && w > l.config.exploiterWinLimit ? l.exploiterHighRun + count : 0;
  if (l.exploiterUpdates >= l.config.exploiterResetEvery) ev.exploiterReset = "age";
  else if (l.exploiterHighRun >= l.config.exploiterWinUpdates) ev.exploiterReset = "winrate";
  if (ev.exploiterReset) resetExploiter(l);
  return ev;
}

function snapshot(l: League): { id: string; dropped: string | null } {
  const main = memberById(l, "main") as Member & { learner: Learner }; // recordUpdates has just set it
  let dropped: string | null = null;
  const hist = byRole(l, "history");
  if (hist.length >= l.config.historyCap) {
    const eligible = [...hist].sort((a, b) => a.born - b.born).slice(l.config.keepOldest);
    if (eligible.length === 0) throw new Error("league: historyCap not above keepOldest");
    let drop = eligible[0];
    let best = pfspWeight(l, drop.id);
    for (const m of eligible) {
      const v = pfspWeight(l, m.id);
      if (v < best) (best = v), (drop = m);
    }
    l.members.splice(l.members.indexOf(drop), 1);
    forget(l, drop.id);
    dropped = drop.id;
  }
  const id = `h${l.mainUpdates}`;
  l.members.push({ id, role: "history", born: l.mainUpdates, learner: cloneLearner(main.learner) });
  return { id, dropped };
}

function forget(l: League, id: string): void {
  for (const k of [...l.payoff.keys()]) if (k.startsWith(`${id}\u0000`) || k.endsWith(`\u0000${id}`)) l.payoff.delete(k);
}

// The exploiter restarts from the newest main snapshot (the current main before the first one). It is a new policy, so its whole payoff record is dropped.
export function resetExploiter(l: League): void {
  const hist = byRole(l, "history");
  const from = hist.length ? hist.reduce((a, b) => (b.born > a.born ? b : a)) : (memberById(l, "main") as Member);
  if (!from.learner) throw new Error("league: nothing to reset the exploiter from");
  (memberById(l, "exploiter") as Member).learner = cloneLearner(from.learner);
  forget(l, "exploiter");
  l.exploiterUpdates = 0;
  l.exploiterHighRun = 0;
  l.resets++;
}

// PFSP weight of opponent g for the main: (1 - w)^2 with w the main's win share, 0.5 when unknown, floored above zero.
export function pfspWeight(l: League, g: string): number {
  const w = pairW(l, "main", g) ?? 0.5;
  return Math.max(l.config.weightFloor, (1 - w) * (1 - w));
}

function pick<T>(items: readonly T[], rng: Rng): T {
  return items[Math.min(items.length - 1, Math.floor(rng() * items.length))];
}

function pickWeighted(ids: readonly string[], weights: readonly number[], rng: Rng): string {
  let total = 0;
  for (const v of weights) total += v;
  let u = rng() * total;
  for (let i = 0; i < ids.length; i++) {
    u -= weights[i];
    if (u < 0) return ids[i];
  }
  return ids[ids.length - 1];
}

// One opponent group for a main world: 0.6 PFSP over history, founders, evolved (and the exploiter at weight 1), 0.2 uniform history, 0.2 uniform founders and evolved.
export function drawOpponent(l: League, rng: Rng): string | null {
  const c = l.config;
  const hist = historyIds(l);
  const fixed = l.members.filter((m) => m.role === "founder" || m.role === "evolved").map((m) => m.id);
  const x = memberById(l, "exploiter")?.learner ? ["exploiter"] : [];
  const pool = [...hist, ...fixed, ...x];
  if (pool.length === 0) return null;
  const u = rng();
  const uniformHistory = u >= c.pfspShare && u < c.pfspShare + c.uniformHistoryShare && hist.length > 0;
  if (uniformHistory) return pick(hist, rng);
  if (u >= c.pfspShare && fixed.length) return pick(fixed, rng);
  return pickWeighted(pool, pool.map((id) => (id === "exploiter" ? 1 : pfspWeight(l, id))), rng); // also the fallback when there are no founders or evolved
}

export function drawWorld(l: League, rng: Rng): WorldDraw {
  const c = l.config;
  if (rng() < c.xWorldShare && memberById(l, "exploiter")?.learner) return { kind: "x", opponents: [], selfShare: 0.5 }; // the draw happens even without an exploiter
  const selfShare = c.selfShareMin + (c.selfShareMax - c.selfShareMin) * rng();
  const groups = 1 + Math.min(c.maxGroups - 1, Math.floor(rng() * c.maxGroups));
  const opponents: string[] = [];
  for (let i = 0; i < groups; i++) {
    const o = drawOpponent(l, rng);
    if (o !== null) opponents.push(o);
  }
  return { kind: "main", opponents, selfShare };
}

// Diagnostics

export interface AncestorMatrix {
  ids: string[]; // history snapshots oldest first, then main
  w: (number | null)[][]; // w[i][j]: share of body pairs where ids[i] outlived ids[j]
}

export function ancestorMatrix(l: League): AncestorMatrix {
  const ids = [...byRole(l, "history")].sort((a, b) => a.born - b.born).map((m) => m.id);
  ids.push("main");
  return { ids, w: ids.map((a) => ids.map((b) => (a === b ? null : pairW(l, a, b)))) };
}

// Forgetting: ancestors the main now loses to (known win share below 0.5 - margin) among those it has met. 0 is none forgotten.
export function forgettingIndex(l: League, margin = 0.05): { index: number; lost: string[] } {
  const lost: string[] = [];
  let met = 0;
  for (const id of historyIds(l)) {
    const w = pairW(l, "main", id);
    if (w === null) continue;
    met++;
    if (w < 0.5 - margin) lost.push(id);
  }
  return { index: met ? lost.length / met : 0, lost };
}

// Cycling: share of member triples with all three pairs known where the beats-relation is a directed 3-cycle (each edge needs |w - 0.5| > margin).
export function cyclingIndex(l: League, margin = 0.05): { index: number; triples: number; cycles: number } {
  const ids = l.members.map((m) => m.id);
  const beats = (a: string, b: string): boolean | null => {
    const w = pairW(l, a, b);
    return w === null || Math.abs(w - 0.5) <= margin ? null : w > 0.5;
  };
  let triples = 0;
  let cycles = 0;
  for (let i = 0; i < ids.length; i++)
    for (let j = i + 1; j < ids.length; j++)
      for (let k = j + 1; k < ids.length; k++) {
        const ab = beats(ids[i], ids[j]);
        const bc = beats(ids[j], ids[k]);
        const ca = beats(ids[k], ids[i]);
        if (ab === null || bc === null || ca === null) continue;
        triples++;
        if ((ab && bc && ca) || (!ab && !bc && !ca)) cycles++;
      }
  return { index: triples ? cycles / triples : 0, triples, cycles };
}

// Mean win share of each member over the members it has met.
export function standings(l: League): { id: string; w: number; met: number }[] {
  return l.members.map((m) => {
    let s = 0;
    let met = 0;
    for (const o of l.members) {
      const w = o.id === m.id ? null : pairW(l, m.id, o.id);
      if (w !== null) (s += w), met++;
    }
    return { id: m.id, w: met ? s / met : 0.5, met };
  });
}

// Save and load

export interface LeagueState {
  version: 1;
  config: LeagueConfig;
  members: { id: string; role: Role; born: number; plan: unknown; genome: number[] | null }[];
  payoff: { a: string; b: string; w: number; n: number }[]; // one entry per unordered pair, a before b in member order
  mainUpdates: number;
  exploiterUpdates: number;
  exploiterHighRun: number;
  resets: number;
}

export function saveLeague(l: League): LeagueState {
  for (const m of l.members) {
    if (m.learner && !m.learner.genome.every(Number.isFinite)) throw new Error(`league: ${m.id} has a non-finite genome, refusing to save`);
  }
  const order = new Map(l.members.map((m, i) => [m.id, i]));
  const payoff: LeagueState["payoff"] = [];
  for (const [k, v] of l.payoff) {
    const [a, b] = k.split("\u0000");
    if ((order.get(a) as number) < (order.get(b) as number)) payoff.push({ a, b, w: v.w, n: v.n });
  }
  return {
    version: 1,
    config: { ...l.config },
    members: l.members.map((m) => ({
      id: m.id,
      role: m.role,
      born: m.born,
      plan: m.learner ? structuredClone(m.learner.plan) : null,
      genome: m.learner ? Array.from(m.learner.genome) : null,
    })),
    payoff,
    mainUpdates: l.mainUpdates,
    exploiterUpdates: l.exploiterUpdates,
    exploiterHighRun: l.exploiterHighRun,
    resets: l.resets,
  };
}

const ROLES: readonly Role[] = ["main", "exploiter", "history", "founder", "evolved"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1e12;
const isFrac = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

function configError(c: LeagueConfig): string | null {
  const ints: (keyof LeagueConfig)[] = ["snapshotEvery", "historyCap", "keepOldest", "emaWorlds", "exploiterResetEvery", "exploiterWinUpdates", "maxGroups"];
  for (const k of ints) if (!isCount(c[k]) || (k !== "keepOldest" && c[k] < 1)) return `${k} must be a positive integer`;
  if (c.historyCap > 64) return "historyCap too large";
  if (c.keepOldest >= c.historyCap) return "keepOldest must be below historyCap";
  if (c.maxGroups > 8) return "maxGroups too large";
  for (const k of ["exploiterWinLimit", "xWorldShare", "selfShareMin", "selfShareMax", "pfspShare", "uniformHistoryShare"] as const) {
    if (!isFrac(c[k])) return `${k} must be in [0, 1]`;
  }
  if (c.selfShareMin > c.selfShareMax) return "selfShareMin above selfShareMax";
  if (c.pfspShare + c.uniformHistoryShare > 1) return "shares add to more than 1";
  if (!(typeof c.weightFloor === "number" && c.weightFloor > 0 && c.weightFloor <= 1)) return "weightFloor must be in (0, 1]";
  return null;
}

// Validates untrusted JSON and rebuilds the league. Throws an Error naming the first problem.
// genomeLength, when given, is the parameter count the engine expects for a plan; leave it out to check only the plan's ranges.
export function loadLeague(raw: unknown, genomeLength?: (plan: BodyPlan) => number): League {
  const bad = (m: string): never => {
    throw new Error(`league state: ${m}`);
  };
  if (!isObj(raw)) return bad("not an object");
  if (raw.version !== 1) bad("unknown version");
  if (!isObj(raw.config)) bad("config missing");
  const cfg = { ...DEFAULT_LEAGUE_CONFIG };
  for (const k of Object.keys(DEFAULT_LEAGUE_CONFIG) as (keyof LeagueConfig)[]) {
    const v = (raw.config as Record<string, unknown>)[k];
    if (typeof v !== "number") bad(`config.${k} missing`);
    cfg[k] = v as number;
  }
  const ce = configError(cfg);
  if (ce) bad(ce);
  for (const k of ["mainUpdates", "exploiterUpdates", "exploiterHighRun", "resets"] as const) if (!isCount(raw[k])) bad(`${k} must be a count`);
  if (!Array.isArray(raw.members) || raw.members.length > MAX_MEMBERS) return bad("members missing or too many");
  const members: Member[] = [];
  const seen = new Set<string>();
  let floats = 0;
  for (const m of raw.members as unknown[]) {
    if (!isObj(m)) return bad("member not an object");
    const { id, role, born, plan, genome } = m;
    if (typeof id !== "string" || id.length === 0 || id.length > 80 || id.includes("\u0000")) return bad("bad member id");
    if (seen.has(id)) return bad(`duplicate member ${id}`);
    seen.add(id);
    if (!ROLES.includes(role as Role)) return bad(`bad role of ${id}`);
    if (!isCount(born)) return bad(`bad born of ${id}`);
    if ((role === "main") !== (id === "main") || (role === "exploiter") !== (id === "exploiter")) return bad(`id ${id} does not match role ${String(role)}`);
    if (role === "history" && (id !== `h${born}` || born > (raw.mainUpdates as number))) return bad(`history member ${id} must be h<born> with born <= mainUpdates`);
    let learner: Learner | null = null;
    if (genome !== null || plan !== null) {
      if (!Array.isArray(genome) || genome.length === 0 || genome.length > MAX_GENOME) return bad(`bad genome of ${id}`);
      if (!genome.every((x) => typeof x === "number" && Number.isFinite(x))) return bad(`non-finite genome of ${id}`);
      const checked = checkPlan(plan);
      if (typeof checked === "string") return bad(`bad plan of ${id}: ${checked}`);
      if (genomeLength && genome.length !== genomeLength(checked)) return bad(`genome of ${id} has ${genome.length} weights, plan needs ${genomeLength(checked)}`);
      floats += genome.length;
      if (floats > MAX_TOTAL_FLOATS) return bad("too many genome values in total");
      learner = { plan: checked, genome: Float32Array.from(genome as number[]) };
    } else if (role !== "main" && role !== "exploiter") return bad(`${id} needs a learner`);
    members.push({ id, role: role as Role, born, learner });
  }
  const count = (r: Role): number => members.filter((m) => m.role === r).length;
  if (count("main") !== 1 || count("exploiter") !== 1) return bad("need exactly one main and one exploiter");
  if (count("history") > cfg.historyCap) return bad("history above cap");
  if (!Array.isArray(raw.payoff)) return bad("payoff missing");
  const payoff = new Map<string, PairStat>();
  for (const p of raw.payoff as unknown[]) {
    if (!isObj(p)) return bad("payoff entry not an object");
    const { a, b, w, n } = p;
    if (typeof a !== "string" || typeof b !== "string" || !seen.has(a) || !seen.has(b) || a === b) return bad("payoff names unknown members");
    if (!isFrac(w) || !isCount(n)) return bad("payoff w must be in [0, 1] and n a count");
    if (payoff.has(key(a, b))) return bad("duplicate payoff pair");
    payoff.set(key(a, b), { w, n });
    payoff.set(key(b, a), { w: 1 - w, n });
  }
  return {
    config: cfg,
    members,
    payoff,
    mainUpdates: raw.mainUpdates as number,
    exploiterUpdates: raw.exploiterUpdates as number,
    exploiterHighRun: raw.exploiterHighRun as number,
    resets: raw.resets as number,
  };
}
