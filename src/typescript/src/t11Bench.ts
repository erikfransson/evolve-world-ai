// T11 fixed benchmark: absolute measures of a learner that do not depend on any training opponent. One jsonl line per learner.
// Usage: node src/t11Bench.ts LEARNER... [--out bench.jsonl] [--baseline LEARNER] [--seeds 64] [--threads 2] [--val] [--live [--worlds 3] [--copies 6] [--founder-copies 800] [--live-seconds 240]]
//        [--founders public/live-founders.json] [--pool FILE] [--library FILE]
// LEARNER is a {plan, genome} file (rlTrain/rlGrad output or a creature file), a directory of them (a --ckpt-dir, files sorted by number), or founder:NAME from the founders file.
// Parts: (1) transfer battery of sim/rl/transfer.ts on TRANSFER_BASE seeds (survival, food/min, poison/min per scope bigger, small, long and "all");
// (2) envs tagged "founders" in envs.ts, if any exist; (3) --live: the learner's copies inserted into a server LiveWorld seeded with founder copies (as docs/rl-notes/probes/b8-live.ts).
// The founders line also has zeroFood: the share of episodes ended by a death before the first bite, per env and "all".
// --val also scores the generated validation family (sim/rl/validationEnvs.ts, --seeds per env, its own seed block) as the "validation" line.
// --baseline scores that learner on the same seeds and worlds too and prints paired differences (learner minus baseline) per measure.

import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_FOUNDERS, fail, loadLibraryFile, loadPoolFile, positiveInt, prepareOut, strictArgs } from "./cliArgs.ts";
import { baselineOf, loadLearners } from "./learnerSpec.ts";
import { pairedTransfer, scoreEnvs, transferScores, zeroFoodShares } from "./rlScore.ts";
import type { PairedScores, Scores, Transfer } from "./rlScore.ts";
import type { Learner } from "./sim/rl/env.ts";
import { createRng } from "./sim/rng.ts";
import { TRANSFER_BASE, batteryEnvs, mean, tInterval } from "./sim/rl/transfer.ts";
import type { Ci } from "./sim/rl/transfer.ts";
import { FOUNDERS_TAG, foundersEnvs, foundersScores } from "./sim/rl/heldScore.ts";
import { VALIDATION_SEED_BASE, validationEnvs } from "./sim/rl/validationEnvs.ts";

export interface LiveScores {
  worlds: number;
  copies: number;
  seconds: number;
  life: number; // mean seconds lived, censored at the horizon
  foodPerMin: number;
  poisonPerMin: number;
  children: number;
  perWorld: { life: number; foodPerMin: number; poisonPerMin: number; children: number }[];
}

export interface BenchArgs {
  learners: string[];
  out?: string;
  baseline?: string;
  seeds: number;
  threads: number;
  val: boolean;
  live: boolean;
  worlds: number;
  copies: number;
  founderCopies: number;
  liveSeconds: number;
  founders: string;
  pool?: string;
  library?: string;
}

export function parseBenchArgs(argv: string[]): BenchArgs {
  const { values, positionals } = strictArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: "string" },
      baseline: { type: "string" },
      seeds: { type: "string", default: "64" },
      threads: { type: "string", default: "2" },
      val: { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      worlds: { type: "string", default: "3" },
      copies: { type: "string", default: "6" },
      "founder-copies": { type: "string", default: "800" },
      "live-seconds": { type: "string", default: "240" },
      founders: { type: "string", default: DEFAULT_FOUNDERS },
      pool: { type: "string" },
      library: { type: "string" },
    },
  });
  if (positionals.length === 0) fail("give at least one learner file, directory or founder:NAME");
  return {
    learners: positionals,
    out: values.out,
    baseline: values.baseline,
    seeds: positiveInt("seeds", values.seeds, 2),
    threads: positiveInt("threads", values.threads),
    val: values.val,
    live: values.live,
    worlds: positiveInt("worlds", values.worlds),
    copies: positiveInt("copies", values.copies),
    founderCopies: positiveInt("founder-copies", values["founder-copies"]),
    liveSeconds: positiveInt("live-seconds", values["live-seconds"]),
    founders: values.founders,
    pool: values.pool,
    library: values.library,
  };
}

interface Tracked { id: number; life: number; children: number; food: number; poison: number; alive: boolean }

// One Live world (server LiveWorld seeded with `founderCopies` of each founder) with `copies` of the learner inserted at visitor energy, run for `seconds`; the server modules are only read.
export async function liveWorldScore(learner: Learner, world: number, copies: number, founderCopies: number, seconds: number, foundersFile: string): Promise<LiveScores["perWorld"][number]> {
  const root = new URL("../../../server/src/", import.meta.url);
  const { LIVE, liveConfig } = await import(new URL("config.ts", root).href);
  const { loadFounders } = await import(new URL("founders.ts", root).href);
  const { LiveWorld } = await import(new URL("liveWorld.ts", root).href);
  const config = structuredClone(liveConfig);
  config.seed = world;
  const live = new LiveWorld(config, null, null);
  const rnd = createRng(world).next;
  live.seedFounders(loadFounders(foundersFile), rnd, founderCopies);
  const eco = live.eco;
  const r = config.creature.radius;
  const track: Tracked[] = [];
  for (let k = 0; k < copies; k++) {
    let x = 0, y = 0;
    do { x = 4 * r + rnd() * (config.world.width - 8 * r); y = 4 * r + rnd() * (config.world.height - 8 * r); } while (eco.world.terrain.touchesRock(x, y, 2 * r));
    const res = eco.insertCreature({ genome: learner.genome, plan: learner.plan, x, y, heading: rnd() * 2 * Math.PI, hue: (37 * (k + 1)) % 360, name: "t11:bench", energy: LIVE.add.startEnergy });
    if (!res.ok) throw new Error(`insert failed: ${res.reason}`);
    const m = eco.get(res.id)!;
    m.lastBirthTick = eco.tick + Math.round(LIVE.add.birthHoldS / config.dt) - m.cooldownTicks; // the visitor add's birth hold, as LiveWorld.addCreatures
    track.push({ id: res.id, life: 0, children: 0, food: 0, poison: 0, alive: true });
  }
  const dt = config.dt, ticks = Math.round(seconds / dt), poll = Math.round(1 / dt);
  while (eco.tick < ticks && !eco.extinct) {
    live.step();
    if (eco.tick % poll === 0) for (const t of track) {
      if (!t.alive) continue;
      const m = eco.get(t.id);
      if (m && m.founderId === t.id) { t.life = m.creature.state.ticksAlive * dt; t.children = m.children; t.food = m.eaten; t.poison = m.poisonBites; } else t.alive = false;
    }
    if (eco.tick % poll === 0 && track.length && track.every((t) => !t.alive)) break; // every copy is dead and its scores froze at death
  }
  const life = track.map((t) => (t.alive ? seconds : t.life));
  const minutes = life.reduce((a, b) => a + b, 0) / 60;
  const sum = (f: (t: Tracked) => number): number => track.reduce((a, t) => a + f(t), 0);
  return { life: mean(life), foodPerMin: sum((t) => t.food) / Math.max(minutes, 1 / 12), poisonPerMin: sum((t) => t.poison) / Math.max(minutes, 1 / 12), children: mean(track.map((t) => t.children)) };
}

export async function liveScore(learner: Learner, a: BenchArgs): Promise<LiveScores> {
  const perWorld: LiveScores["perWorld"] = [];
  for (let w = 1; w <= a.worlds; w++) perWorld.push(await liveWorldScore(learner, w, a.copies, a.founderCopies, a.liveSeconds, a.founders));
  const avg = (k: keyof LiveScores["perWorld"][number]): number => mean(perWorld.map((p) => p[k]));
  return { worlds: a.worlds, copies: a.copies, seconds: a.liveSeconds, life: avg("life"), foodPerMin: avg("foodPerMin"), poisonPerMin: avg("poisonPerMin"), children: avg("children"), perWorld };
}

// ---- main ----

const f = (x: number, d = 2): string => x.toFixed(d);
const sgn = (c: Ci, d = 2): string => `${c.mean >= 0 ? "+" : ""}${f(c.mean, d)} [${f(c.lo, d)}, ${f(c.hi, d)}]`;
const scoreLine = (name: string, scope: string, s: Scores): string => `${name.padEnd(28)} ${scope.padEnd(8)} survival ${f(s.survival, 3)}  food/min ${f(s.foodPerMin)}  poison/min ${f(s.poisonPerMin)}`;

async function main(): Promise<void> {
  const a = parseBenchArgs(process.argv.slice(2));
  prepareOut(a.out);
  const pool = loadPoolFile(a.pool), library = loadLibraryFile(a.library, a.founders);
  const named = a.learners.flatMap((s) => loadLearners(s, a.founders));
  const base = a.baseline ? baselineOf(a.baseline, a.founders) : null;
  const all = base ? [base, ...named] : named;
  const envs = batteryEnvs(), fEnvs = foundersEnvs();
  if (fEnvs.length === 0) console.error(`note: no envs tagged "${FOUNDERS_TAG}" in envs.ts, skipping the founders slot`);
  const learners = all.map((n) => n.learner);

  const t0 = performance.now();
  const tr = await scoreEnvs(learners, envs, a.seeds, a.threads, pool, library);
  const trSec = (performance.now() - t0) / 1000 / all.length;
  const t1 = performance.now();
  const fr = fEnvs.length ? await scoreEnvs(learners, fEnvs, a.seeds, a.threads, pool, library) : null;
  const frSec = (performance.now() - t1) / 1000 / all.length;

  const vEnvs = validationEnvs();
  const vr = a.val ? await scoreEnvs(learners, vEnvs, a.seeds, a.threads, pool, library, VALIDATION_SEED_BASE) : null;

  const live: (LiveScores | null)[] = [], liveSec: number[] = [];
  for (const n of all) {
    if (!a.live) { live.push(null); liveSec.push(0); continue; }
    const t = performance.now();
    live.push(await liveScore(n.learner, a));
    liveSec.push((performance.now() - t) / 1000);
  }

  for (let i = base ? 1 : 0; i < all.length; i++) {
    const n = all[i]!;
    const line: Record<string, unknown> = {
      format: "t11-bench", version: 1, name: n.name, source: n.source, seedBase: TRANSFER_BASE, seeds: a.seeds,
      transfer: transferScores(tr[i]!, envs),
      founders: fr ? foundersScores(fr[i]!, fEnvs) : null,
      zeroFood: fr ? zeroFoodShares(fr[i]!, fEnvs) : null,
      validation: vr ? foundersScores(vr[i]!, vEnvs) : null,
      live: live[i],
      seconds: { transfer: trSec, founders: fr ? frSec : null, live: a.live ? liveSec[i] : null },
    };
    if (base) {
      line.baseline = base.name;
      line.pairedTransfer = pairedTransfer(tr[i]!, tr[0]!, envs);
      line.pairedValidation = vr ? pairedTransfer(vr[i]!, vr[0]!, vEnvs).all : null;
      line.pairedFounders = fr ? pairedTransfer(fr[i]!, fr[0]!, fEnvs).all : null;
      const lb = live[0], ll = live[i];
      line.pairedLive = lb && ll ? Object.fromEntries((["life", "foodPerMin", "poisonPerMin", "children"] as const).map((k) => [k, tInterval(ll.perWorld.map((p, w) => p[k] - lb.perWorld[w]![k]))])) : null;
    }
    const text = JSON.stringify(line, (_, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v));
    console.log(`${n.name}: transfer ${f(trSec, 1)} s${fr ? `, founders ${f(frSec, 1)} s` : ""}${a.live ? `, live ${f(liveSec[i]!, 1)} s` : ""}`);
    for (const [scope, s] of Object.entries(line.transfer as Transfer)) console.log(scoreLine(n.name, scope, s));
    if (line.founders) console.log(scoreLine(n.name, "founders", line.founders as Scores));
    if (line.zeroFood) console.log(`${n.name.padEnd(28)} zero-food starvation share ${Object.entries(line.zeroFood as Record<string, number>).map(([k, v]) => `${k} ${f(v, 3)}`).join("  ")}`);
    if (line.validation) console.log(scoreLine(n.name, "validation", line.validation as Scores));
    const lv = live[i];
    if (lv) console.log(`${n.name.padEnd(28)} live     life ${f(lv.life, 1)} s  food/min ${f(lv.foodPerMin)}  poison/min ${f(lv.poisonPerMin)}  children ${f(lv.children)}  (${lv.worlds} worlds x ${lv.copies} copies, ${lv.seconds} s)`);
    if (base) {
      console.log(`paired difference to ${base.name} (95% CI over ${a.seeds} seeds${a.live ? ", live over worlds" : ""}):`);
      for (const [scope, d] of Object.entries(line.pairedTransfer as Record<string, PairedScores>)) console.log(`  ${scope.padEnd(8)} survival ${sgn(d.survival, 3)}  food/min ${sgn(d.foodPerMin)}  poison/min ${sgn(d.poisonPerMin)}`);
      const pf = line.pairedFounders as PairedScores | null;
      if (pf) console.log(`  founders survival ${sgn(pf.survival, 3)}  food/min ${sgn(pf.foodPerMin)}  poison/min ${sgn(pf.poisonPerMin)}`);
      const pv = line.pairedValidation as PairedScores | null;
      if (pv) console.log(`  validation survival ${sgn(pv.survival, 3)}  food/min ${sgn(pv.foodPerMin)}  poison/min ${sgn(pv.poisonPerMin)}`);
      const pl = line.pairedLive as Record<string, Ci> | null;
      if (pl) console.log(`  live     life ${sgn(pl.life!, 1)}  food/min ${sgn(pl.foodPerMin!)}  poison/min ${sgn(pl.poisonPerMin!)}  children ${sgn(pl.children!)}`);
    }
    if (a.out) appendFileSync(resolve(a.out), text + "\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
