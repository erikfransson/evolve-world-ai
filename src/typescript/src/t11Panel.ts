// T11 standing overfit panel: one command, one compact table per learner, one JSON line per learner.
// Usage: node src/t11Panel.ts LEARNER... [--baseline LEARNER] [--seeds 256] [--aggr-seeds 32] [--threads 2] [--parts founders,validation,transfer,aggr] [--out panel.jsonl]
//        [--founders public/live-founders.json] [--pool FILE] [--library FILE]
// LEARNER and --baseline are as for t11Bench. Parts: founders (survival and zero-food share per Founders env, real founder rivals), validation (generated family),
// transfer (battery "all"), aggr (aggrBench probes on --aggr-seeds seeds: still 22/150, graded still 22/50 and 60/150, moving 22/150; selectivity, first hits, low share).
// With --baseline every measure also gets the baseline value and the paired difference (same seeds; t interval over seeds, bootstrap over seeds for selectivity).
// Not done: a smaller seed count for the near-saturated crags-brawl env (O6 Neyman allocation), it runs at --seeds like the others.

import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fail, loadLibraryFile, loadPoolFile, positiveInt, prepareOut, strictArgs } from "./cliArgs.ts";
import { AGGR_DEFAULTS, FULL, LOW, runProbe } from "./sim/rl/aggrProbe.ts";
import type { AggrRow, AggrSetup } from "./sim/rl/aggrProbe.ts";
import { TRANSFER_BASE, batteryEnvs, mean, tInterval } from "./sim/rl/transfer.ts";
import type { Ci, GenomeResult } from "./sim/rl/transfer.ts";
import { VALIDATION_SEED_BASE, validationEnvs } from "./sim/rl/validationEnvs.ts";
import { foundersEnvs, loadLearners, pairedTransfer, scoreEnvs, transferScores, zeroFoodShares } from "./t11Bench.ts";
import type { Named } from "./t11Bench.ts";

const DEFAULT_FOUNDERS = fileURLToPath(new URL("../public/live-founders.json", import.meta.url));
export const PARTS = ["founders", "validation", "transfer", "aggr"] as const;
export type Part = (typeof PARTS)[number];
const MOVERS = ["Grazer", "Gentle Grazer", "Pathfinder"]; // as aggrBench --moving

// aggrBench calls of the panel: still targets at three energy pairs and the 22/150 pair with moving targets.
export const AGGR_CONFIGS = [
  { id: "still 22/150", low: 22, full: 150, moving: false },
  { id: "graded 22/50", low: 22, full: 50, moving: false },
  { id: "graded 60/150", low: 60, full: 150, moving: false },
  { id: "moving 22/150", low: 22, full: 150, moving: true },
] as const;
export const AGGR_SEED_BASE = 7000; // aggrBench default

export interface PanelArgs { learners: string[]; baseline?: string; seeds: number; aggrSeeds: number; threads: number; parts: Part[]; out?: string; founders: string; pool?: string; library?: string }

export function parsePanelArgs(argv: string[]): PanelArgs {
  const { values, positionals } = strictArgs({
    args: argv,
    allowPositionals: true,
    options: {
      baseline: { type: "string" },
      seeds: { type: "string", default: "256" },
      "aggr-seeds": { type: "string", default: "32" },
      threads: { type: "string", default: "2" },
      parts: { type: "string", default: PARTS.join(",") },
      out: { type: "string" },
      founders: { type: "string", default: DEFAULT_FOUNDERS },
      pool: { type: "string" },
      library: { type: "string" },
    },
  });
  if (positionals.length === 0) fail("give at least one learner file, directory or founder:NAME");
  const parts = values.parts.split(",").map((p) => p.trim()).filter(Boolean);
  for (const p of parts) if (!(PARTS as readonly string[]).includes(p)) fail(`--parts: unknown part "${p}" (${PARTS.join(", ")})`);
  if (parts.length === 0) fail("--parts is empty");
  return {
    learners: positionals, baseline: values.baseline, seeds: positiveInt("seeds", values.seeds, 2), aggrSeeds: positiveInt("aggr-seeds", values["aggr-seeds"], 2),
    threads: positiveInt("threads", values.threads), parts: parts as Part[], out: values.out, founders: values.founders, pool: values.pool, library: values.library,
  };
}

export interface Measure { value: number; base?: number; diff?: Ci }
export type Measures = Record<string, Measure>; // insertion order is the table order

// Selectivity of one learner from its probe rows, and the paired difference to a baseline's rows (same seeds), 95% bootstrap over seeds.
const selOf = (rows: readonly AggrRow[], idx: readonly number[]): number => {
  let e = 0, n = 0;
  for (const k of idx) { const r = rows[k]!; e += r.first[LOW] - r.chance; n += r.first[LOW] + r.first[FULL]; }
  return n ? e / n : 0;
};
export function pairedSelectivity(a: readonly AggrRow[], b: readonly AggrRow[], resamples = 1000): Ci {
  const n = Math.min(a.length, b.length), all = Array.from({ length: n }, (_, k) => k);
  const point = selOf(a, all) - selOf(b, all);
  let s = 12345;
  const rnd = (): number => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const stats: number[] = [];
  for (let i = 0; i < resamples; i++) {
    const idx = Array.from({ length: n }, () => Math.floor(rnd() * n));
    stats.push(selOf(a, idx) - selOf(b, idx));
  }
  stats.sort((x, y) => x - y);
  return { mean: point, lo: stats[Math.floor(0.025 * resamples)]!, hi: stats[Math.floor(0.975 * resamples)]!, n };
}

const survivalDiff = (a: GenomeResult, b: GenomeResult, id: string, metric: "survival" | "zeroFood"): Ci => tInterval(a.envs[id]![metric].map((v, s) => v - b.envs[id]![metric][s]!));

export function aggrSetup(c: { low: number; full: number; moving: boolean }, movers: AggrSetup["movers"]): AggrSetup {
  return { ...AGGR_DEFAULTS, lowEnergy: c.low, fullEnergy: c.full, ...(c.moving ? { movers } : {}) };
}

function put(m: Measures, key: string, value: number, base?: number, diff?: Ci): void {
  m[key] = { value, ...(base === undefined ? {} : { base }), ...(diff ? { diff } : {}) };
}

const f = (x: number, d = 3): string => (Number.isFinite(x) ? x.toFixed(d) : "-");
const sg = (x: number, d = 3): string => (x >= 0 ? "+" : "") + f(x, d);

export function formatPanel(name: string, baseline: string | null, m: Measures): string {
  const w = Math.max(...Object.keys(m).map((k) => k.length), 7);
  const head = `${name}${baseline ? `  vs ${baseline}` : ""}`;
  const lines = [head, `${"measure".padEnd(w)}  ${"value".padStart(7)}${baseline ? `  ${"base".padStart(7)}  ${"diff [95% CI]".padStart(24)}` : ""}`];
  for (const [k, v] of Object.entries(m)) {
    const d = v.diff, fv = (x: number): string => (k.endsWith("first hits") ? String(x) : f(x));
    lines.push(`${k.padEnd(w)}  ${fv(v.value).padStart(7)}${baseline ? `  ${(v.base === undefined ? "" : fv(v.base)).padStart(7)}  ${(d ? `${sg(d.mean)} [${sg(d.lo)}, ${sg(d.hi)}]` : "").padStart(24)}` : ""}`);
  }
  return lines.join("\n");
}

export async function runPanel(a: PanelArgs, log: (s: string) => void = console.error): Promise<{ named: Named; base: Named | null; measures: Measures; seconds: Record<string, number> }[]> {
  const pool = loadPoolFile(a.pool), library = loadLibraryFile(a.library); // the library holds the real founders as rivals, as t11Bench
  const named = a.learners.flatMap((s) => loadLearners(s, a.founders));
  const base = a.baseline ? loadLearners(a.baseline, a.founders)[0]! : null;
  const all = base ? [base, ...named] : named;
  const learners = all.map((n) => n.learner), off = base ? 1 : 0;
  const has = (p: Part): boolean => a.parts.includes(p);
  const out = named.map((n) => ({ named: n, base, measures: {} as Measures, seconds: {} as Record<string, number> }));
  const timed = async <T>(part: string, run: () => Promise<T> | T): Promise<T> => {
    const t = performance.now();
    const r = await run();
    const s = (performance.now() - t) / 1000;
    for (const o of out) o.seconds[part] = Math.round((10 * s) / all.length) / 10;
    log(`${part}: ${s.toFixed(1)} s`);
    return r;
  };

  if (has("founders")) {
    const envs = foundersEnvs();
    const r = await timed("founders", () => scoreEnvs(learners, envs, a.seeds, a.threads, pool, library));
    out.forEach((o, k) => {
      const g = r[k + off]!, b = base ? r[0]! : null, z = zeroFoodShares(g, envs), zb = b ? zeroFoodShares(b, envs) : null;
      const pf = b ? pairedTransfer(g, b, envs).all!.survival : undefined;
      put(o.measures, "founders all survival", transferScores(g, envs).all!.survival, b ? transferScores(b, envs).all!.survival : undefined, pf);
      put(o.measures, "founders all zeroFood", z.all!, zb?.all, b ? tInterval(envs.flatMap((e) => g.envs[e.env.id]!.zeroFood.map((v, s) => v - b.envs[e.env.id]!.zeroFood[s]!))) : undefined);
      for (const e of envs) {
        const id = e.env.id;
        put(o.measures, `founders ${id} survival`, mean(g.envs[id]!.survival), b ? mean(b.envs[id]!.survival) : undefined, b ? survivalDiff(g, b, id, "survival") : undefined);
        put(o.measures, `founders ${id} zeroFood`, z[id]!, zb?.[id], b ? survivalDiff(g, b, id, "zeroFood") : undefined);
      }
    });
  }
  if (has("validation")) {
    const envs = validationEnvs();
    const r = await timed("validation", () => scoreEnvs(learners, envs, a.seeds, a.threads, pool, library, 0, VALIDATION_SEED_BASE));
    out.forEach((o, k) => {
      const g = r[k + off]!, b = base ? r[0]! : null;
      put(o.measures, "validation all survival", transferScores(g, envs).all!.survival, b ? transferScores(b, envs).all!.survival : undefined, b ? pairedTransfer(g, b, envs).all!.survival : undefined);
    });
  }
  if (has("transfer")) {
    const envs = batteryEnvs();
    const r = await timed("transfer", () => scoreEnvs(learners, envs, a.seeds, a.threads, pool, library, 0, TRANSFER_BASE));
    out.forEach((o, k) => {
      const g = r[k + off]!, b = base ? r[0]! : null, t = transferScores(g, envs).all!, tb = b ? transferScores(b, envs).all! : null, p = b ? pairedTransfer(g, b, envs).all! : null;
      put(o.measures, "transfer all survival", t.survival, tb?.survival, p?.survival);
      put(o.measures, "transfer all food/min", t.foodPerMin, tb?.foodPerMin, p?.foodPerMin);
      put(o.measures, "transfer all poison/min", t.poisonPerMin, tb?.poisonPerMin, p?.poisonPerMin);
    });
  }
  if (has("aggr")) {
    const movers = MOVERS.map((n) => loadLearners(`founder:${n}`, a.founders)[0]!.learner);
    const seeds = Array.from({ length: a.aggrSeeds }, (_, i) => AGGR_SEED_BASE + i);
    const res = await timed("aggr", () => AGGR_CONFIGS.map((c) => all.map((n) => runProbe({ kind: "brain", learner: n.learner }, aggrSetup(c, movers), seeds))));
    AGGR_CONFIGS.forEach((c, ci) => out.forEach((o, k) => {
      const mine = res[ci]![k + off]!, theirs = base ? res[ci]![0]! : null;
      put(o.measures, `aggr ${c.id} selectivity`, mine.metrics.selectivity.mean, theirs?.metrics.selectivity.mean, theirs ? pairedSelectivity(mine.rows, theirs.rows) : undefined);
      put(o.measures, `aggr ${c.id} first hits`, mine.metrics.firstHits, theirs?.metrics.firstHits);
      put(o.measures, `aggr ${c.id} low share`, mine.metrics.hitShare, theirs?.metrics.hitShare);
    }));
  }
  return out;
}

async function main(): Promise<void> {
  const a = parsePanelArgs(process.argv.slice(2));
  prepareOut(a.out);
  const res = await runPanel(a);
  for (const r of res) {
    console.log(formatPanel(r.named.name, r.base?.name ?? null, r.measures) + "\n");
    const line = { format: "t11-panel", version: 1, name: r.named.name, source: r.named.source, baseline: r.base?.name ?? null, seeds: a.seeds, aggrSeeds: a.aggrSeeds, parts: a.parts, measures: r.measures, seconds: r.seconds };
    if (a.out) appendFileSync(resolve(a.out), JSON.stringify(line, (_, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v)) + "\n");
  }
  process.exit(0); // the kept scoring workers are unref'd, this only skips waiting for them
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
