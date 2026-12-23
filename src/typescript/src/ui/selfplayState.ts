import type { StoredLearner } from "../sim/rl/library.ts";
import { foundersEnvs } from "../sim/rl/heldScore.ts";
import type { HeldScore } from "../sim/rl/heldScore.ts";
import type { LeagueRow, SelfPlayOut } from "../worker/selfPlayProtocol.ts";

// What the Self-play tab shows of a run, built from the worker's messages one at a time. Plain data, so it is tested without a page.

export const PLATEAU_SURVIVAL = 0.72; // held survival from which self-play stops gaining (the founders sit at 0.73 to 0.76)

export type SelfPlayStatus = "idle" | "running" | "paused" | "stopping" | "done";

// One round as the curves need it (the worker's log has more, such as the opponent counts).
export interface RoundPoint {
  round: number;
  share: number; // main bodies' mean life as a share of the episode
  foodPerMin: number;
  poisonPerMin: number;
  killsPerMin: number;
  wall: number; // seconds
}

export const OPPONENT_WINDOW = 50; // rounds the opponent mix looks back over

export interface SelfPlayView {
  status: SelfPlayStatus;
  rounds: RoundPoint[];
  updates: number;
  seconds: number; // wall time spent in rounds
  start: HeldScore | null; // the starting creature on the held-out check
  helds: { round: number; score: HeldScore }[];
  best: { round: number; score: HeldScore; learner: StoredLearner } | null; // by held-out survival
  latest: { round: number; learner: StoredLearner } | null;
  league: { round: number; rows: LeagueRow[] } | null;
  snapshots: string[]; // ids (h<update>) of the main's frozen snapshots, in order taken
  regimes: Record<string, number>; // worlds played per regime, whole run
  recentOpponents: Record<string, number>[]; // opponent bodies per round, last OPPONENT_WINDOW rounds
  notes: string[];
  error: string | null;
}

export const emptyView = (): SelfPlayView => ({ status: "idle", rounds: [], updates: 0, seconds: 0, start: null, helds: [], best: null, latest: null, league: null, snapshots: [], regimes: {}, recentOpponents: [], notes: [], error: null });

// The view after one message of the worker (the view is changed in place and returned).
export function applyOut(v: SelfPlayView, m: SelfPlayOut): SelfPlayView {
  if (m.type === "ready") {
    v.start = m.held;
    if (m.held.survival >= PLATEAU_SURVIVAL) v.notes.push(`This creature already scores ${m.held.survival.toFixed(2)}, near the best self-play reaches. Expect small changes.`);
    if (m.poolMissing) v.notes.push("The seed pool did not load.");
    if (m.foundersMissing) v.notes.push("The Live founders did not load: the league has no founders and the held-out check has random rivals.");
  } else if (m.type === "round") {
    const l = m.log;
    v.rounds.push({ round: l.round, share: l.mainLifeShare, foodPerMin: l.foodPerMin, poisonPerMin: l.poisonPerMin, killsPerMin: l.killsPerMin, wall: l.wall });
    v.updates = l.updates;
    v.seconds += l.wall;
    for (const [k, n] of Object.entries(l.regimes)) v.regimes[k] = (v.regimes[k] ?? 0) + n;
    v.recentOpponents.push(l.opponents);
    if (v.recentOpponents.length > OPPONENT_WINDOW) v.recentOpponents.shift();
    if (l.snapshot) v.snapshots.push(l.snapshot);
  } else if (m.type === "held") v.helds.push({ round: m.round, score: m.score });
  else if (m.type === "learner") {
    if (m.which === "latest") v.latest = { round: m.round, learner: m.learner };
    else {
      const score = m.round === 0 ? v.start : v.helds.find((h) => h.round === m.round)?.score; // the "held" message that flags it comes first
      if (score) v.best = { round: m.round, score, learner: m.learner };
    }
  } else if (m.type === "league") v.league = { round: m.round, rows: m.rows };
  else if (m.type === "note") v.notes.push(m.message);
  else if (m.type === "error") {
    v.error = m.message;
    v.status = "idle";
  } else if (m.type === "done") v.status = "done";
  return v;
}

// Opponent bodies over the last rounds as shares of all, largest first; the history snapshots are summed into one entry.
export function opponentMix(recent: readonly Record<string, number>[]): { name: string; share: number }[] {
  const total: Record<string, number> = {};
  let all = 0;
  for (const r of recent) {
    for (const [id, n] of Object.entries(r)) {
      const key = /^h\d+$/.test(id) ? "own snapshots" : id.replace(/^(founder|evolved):/, "");
      total[key] = (total[key] ?? 0) + n;
      all += n;
    }
  }
  return Object.entries(total).map(([name, n]) => ({ name, share: n / all })).sort((a, b) => b.share - a.share);
}

// ---- curves

interface Pt {
  iter: number;
  v: number;
}
export interface Curve {
  train: Pt[]; // per round
  held: Pt[]; // the held-out checks, round 0 the starting creature
  floor?: number;
}
export type CurveId = "share" | "food" | "poison" | "kills";

const finite = (pts: Pt[]): Pt[] => pts.filter((p) => Number.isFinite(p.v));

// The four curves: each training measure over rounds and, where the held-out check measures the same thing, its checks beside it. Kills are training only.
export function curves(v: SelfPlayView): Record<CurveId, Curve> {
  const checks = [...(v.start ? [{ round: 0, score: v.start }] : []), ...v.helds];
  const train = (f: (r: RoundPoint) => number): Pt[] => finite(v.rounds.map((r) => ({ iter: r.round, v: f(r) })));
  const held = (f: (s: HeldScore) => number): Pt[] => checks.map((c) => ({ iter: c.round, v: f(c.score) }));
  return {
    share: { train: train((r) => r.share), held: held((s) => s.survival), floor: 0 },
    food: { train: train((r) => r.foodPerMin), held: held((s) => s.foodPerMin), floor: 0 },
    poison: { train: train((r) => r.poisonPerMin), held: held((s) => s.poisonPerMin), floor: 0 },
    kills: { train: train((r) => r.killsPerMin), held: [], floor: 0 },
  };
}

// A held-out change since the start as text and a direction ("up" is better); survival is a share, so changes under half a point are flat.
export function heldChange(now: number, start: number): { text: string; dir: "up" | "down" | "flat" } {
  const d = now - start;
  if (Math.abs(d) < 0.005) return { text: "±0", dir: "flat" };
  return { text: `${d > 0 ? "+" : "−"}${Math.abs(d).toFixed(3)}`, dir: d > 0 ? "up" : "down" };
}

// The world types played as shares of all worlds, largest first.
export function worldMix(regimes: Record<string, number>): { name: string; share: number }[] {
  const all = Object.values(regimes).reduce((a, b) => a + b, 0);
  return all ? Object.entries(regimes).map(([name, n]) => ({ name, share: n / all })).sort((a, b) => b.share - a.share) : [];
}

// ---- what the held-out check says

export const SETTLE_CHECKS = 10; // checks (start included) before a run can count as settled
export const SETTLE_GAIN = 0.05; // survival per 100 rounds: a gain worth training on for
const SETTLE_Z = 1.645; // one-sided 95%
const FALLBACK_SE = 0.04; // a check without a standard error (one seed): about 12 seeds per env
export const PATCH_ENVS = ["bloom-race", "six-realms"]; // the founders envs whose food sits in a patch, far from most starts
export const PATCH_GAP = 0.06; // how far the patch envs' mean survival lies under the others' for the sight hint

// True when the last two thirds of the checks rule out a gain of SETTLE_GAIN per 100 rounds: the 95% upper bound of their fitted trend lies below it.
// The noise of one check is the larger of the scatter about the fit and the check's own standard error, so a noisier check needs more of them.
export function settled(v: Pick<SelfPlayView, "start" | "helds">): boolean {
  const checks = [...(v.start ? [{ round: 0, score: v.start }] : []), ...v.helds];
  if (checks.length < SETTLE_CHECKS) return false;
  const recent = checks.slice(Math.floor(checks.length / 3)), n = recent.length;
  const avg = (f: (c: (typeof recent)[number]) => number): number => recent.reduce((a, c) => a + f(c), 0) / n;
  const x0 = avg((c) => c.round), y0 = avg((c) => c.score.survival);
  const spread = avg((c) => (c.round - x0) ** 2);
  const slope = avg((c) => (c.round - x0) * (c.score.survival - y0)) / spread;
  const scatter = Math.sqrt((avg((c) => (c.score.survival - y0 - slope * (c.round - x0)) ** 2) * n) / (n - 2));
  const noise = Math.max(scatter, avg((c) => c.score.se ?? FALLBACK_SE));
  return 100 * (slope + (SETTLE_Z * noise) / Math.sqrt(n * spread)) < SETTLE_GAIN;
}

// Survival per founders env, in the envs' order (empty for a score without the per-env part).
export function envBars(s: HeldScore): { id: string; name: string; value: number }[] {
  return s.byEnv ? foundersEnvs().filter((e) => s.byEnv![e.env.id] !== undefined).map((e) => ({ id: e.env.id, name: e.env.name, value: s.byEnv![e.env.id]! })) : [];
}

// Text when the patch envs are the weak ones: the creature starves where food lies far away, which longer sight addresses.
export function sightHint(s: HeldScore): string | null {
  const bars = envBars(s);
  const of = (patch: boolean): number[] => bars.filter((b) => PATCH_ENVS.includes(b.id) === patch).map((b) => b.value);
  const [p, o] = [of(true), of(false)];
  if (p.length < PATCH_ENVS.length || !o.length) return null;
  const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
  return mean(o) - mean(p) >= PATCH_GAP ? "Bloom race and Six Realms are the weak worlds, where food lies in a patch far from most starts. A creature with longer sight (more or longer rays in Design) often does better there." : null;
}
