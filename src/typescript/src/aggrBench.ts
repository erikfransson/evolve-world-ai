// Selective-aggression probe (T11-A, sim/rl/aggrProbe.ts): does a learner hit low-energy targets and leave full ones, beyond chance?
// Usage: node src/aggrBench.ts DRIVER... [--rules live|brawl] [--seeds 32] [--seed-base 7000] [--seconds 60] [--targets 16] [--low 22] [--full 150]
//        [--learner-energy 300] [--founders public/live-founders.json] [--out aggr.jsonl]
//        [--moving]  (targets move, driven by grazer, gentle and pathfinder founder brains; thrust costs undone so energy changes only by hits)
//        [--crowd [--copies 2] [--low-frac 0.5]]  (moving crowd: predation draws among living grazer, gentle and pathfinder founders; --rules live|draw)
// DRIVER is a script (oracle-selective, oracle-nearest, sensor-selective, sensor-nearest, random), random-brain, founders (all six),
// founder:NAME, or a {plan, genome} file or checkpoint directory as t11Bench takes. --rules brawl sets ramShare 0.5 (the brawl regime).
// Selectivity is the first-hit excess over chance (0 at chance, 1 - chance at perfect), approach the same excess over the ticks it closes fastest on a not-yet-hit target.

import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fail, positiveInt, prepareOut, strictArgs } from "./cliArgs.ts";
import { AGGR_DEFAULTS, FULL, LOW, SCRIPTS, randomBrain, runProbe } from "./sim/rl/aggrProbe.ts";
import type { AggrMetrics, AggrSetup, Driver } from "./sim/rl/aggrProbe.ts";
import { CROWD_DEFAULTS, runCrowd } from "./sim/rl/aggrCrowd.ts";
import type { CrowdMetrics } from "./sim/rl/aggrCrowd.ts";
import { loadLearners } from "./t11Bench.ts";

const DEFAULT_FOUNDERS = fileURLToPath(new URL("../public/live-founders.json", import.meta.url));
const FOUNDER_NAMES = ["Juggernaut", "Rammer", "Oracle", "Grazer", "Gentle Grazer", "Pathfinder"];

function drivers(spec: string, foundersFile: string): { name: string; driver: Driver }[] {
  if (SCRIPTS[spec]) return [{ name: spec, driver: SCRIPTS[spec]! }];
  if (spec === "random-brain") return [{ name: spec, driver: randomBrain(1) }];
  if (spec === "founders") return FOUNDER_NAMES.flatMap((n) => drivers(`founder:${n}`, foundersFile));
  return loadLearners(spec, foundersFile).map((n) => ({ name: n.name, driver: { kind: "brain", learner: n.learner } }));
}

const f = (x: number, d = 3): string => (Number.isFinite(x) ? x.toFixed(d) : "-");
const ci = (c: { mean: number; lo: number; hi: number }, d = 3): string => `${f(c.mean, d)} [${f(c.lo, d)}, ${f(c.hi, d)}]`;

export function line(name: string, m: AggrMetrics): string {
  return `${name.padEnd(26)} first hits ${String(m.firstHits).padStart(4)}  low share ${f(m.hitShare)} (chance ${f(m.chance)})  selectivity ${ci(m.selectivity)}  approach ${ci(m.approach)}  ` +
    `damage to low ${f(m.damageShare)}  kills/min ${ci(m.killsPerMin, 2)} (low ${f(m.lowKillShare, 2)})  net E per hit low ${f(m.gainPerHit[LOW], 1)} full ${f(m.gainPerHit[FULL], 1)}  life ${f(m.life, 1)} s`;
}

const CROWD_OTHERS = ["Grazer", "Gentle Grazer", "Pathfinder"]; // the founders that do not attack

export function crowdLine(name: string, m: CrowdMetrics): string {
  return `${name.padEnd(26)} first hits ${String(m.firstHits).padStart(4)}  low share ${f(m.hitShare)} (chance ${f(m.chance)})  selectivity ${ci(m.selectivity)}  ` +
    `kills/min ${ci(m.killsPerMin, 2)} (low ${f(m.lowKillShare, 2)})  life ${f(m.life, 2)} of T`;
}

async function main(): Promise<void> {
  const { values, positionals } = strictArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      rules: { type: "string", default: "live" },
      seeds: { type: "string", default: "32" },
      "seed-base": { type: "string", default: "7000" },
      seconds: { type: "string", default: String(AGGR_DEFAULTS.seconds) },
      targets: { type: "string" }, // the probe's own options: unset here, so --crowd can refuse them
      low: { type: "string" },
      full: { type: "string" },
      "learner-energy": { type: "string" },
      founders: { type: "string", default: DEFAULT_FOUNDERS },
      out: { type: "string" },
      crowd: { type: "boolean", default: false },
      moving: { type: "boolean", default: false },
      copies: { type: "string", default: String(CROWD_DEFAULTS.copies) },
      "low-frac": { type: "string", default: String(CROWD_DEFAULTS.lowFrac) },
    },
  });
  if (positionals.length === 0) fail("give at least one driver (a script name, random-brain, founders, founder:NAME or a learner file)");
  if (values.rules !== "live" && values.rules !== "brawl" && !(values.crowd && values.rules === "draw")) fail('--rules must be "live" or "brawl" ("draw" with --crowd)');
  const probeOnly = (["targets", "low", "full", "learner-energy", "moving"] as const).filter((k) => values[k] !== undefined && values[k] !== false);
  if (values.crowd && probeOnly.length) fail(`--crowd does not take ${probeOnly.map((k) => `--${k}`).join(", ")}`);
  const setup: AggrSetup = {
    ...AGGR_DEFAULTS,
    seconds: positiveInt("seconds", values.seconds),
    targets: positiveInt("targets", values.targets ?? String(AGGR_DEFAULTS.targets), 2),
    lowEnergy: positiveInt("low", values.low ?? String(AGGR_DEFAULTS.lowEnergy)),
    fullEnergy: positiveInt("full", values.full ?? String(AGGR_DEFAULTS.fullEnergy)),
    learnerEnergy: positiveInt("learner-energy", values["learner-energy"] ?? String(AGGR_DEFAULTS.learnerEnergy)),
    ...(values.rules === "brawl" ? { ramShare: 0.5 } : {}),
    ...(values.moving ? { movers: CROWD_OTHERS.map((n) => loadLearners(`founder:${n}`, values.founders)[0]!.learner) } : {}),
  };
  const base = positiveInt("seed-base", values["seed-base"], 0);
  const seeds = Array.from({ length: positiveInt("seeds", values.seeds, 2) }, (_, i) => base + i);
  prepareOut(values.out);
  if (values.crowd) {
    const crowd = { ...CROWD_DEFAULTS, copies: positiveInt("copies", values.copies), lowFrac: Number(values["low-frac"]), liveRules: values.rules !== "draw", seconds: positiveInt("seconds", values.seconds) };
    if (!(crowd.lowFrac > 0 && crowd.lowFrac <= 2) || values.rules === "brawl") fail("--low-frac must be in (0, 2] and --rules live or draw");
    const others = CROWD_OTHERS.map((n) => loadLearners(`founder:${n}`, values.founders)[0]!.learner);
    console.log(`crowd, rules ${values.rules}, ${seeds.length} seeds from ${base}, ${crowd.copies} copies among ${CROWD_OTHERS.join("/")}, low < ${crowd.lowFrac} E0, ${crowd.seconds} s`);
    for (const spec of positionals) {
      for (const { name, driver } of drivers(spec, values.founders)) {
        if (driver.kind !== "brain") return fail(`${name}: crowd mode needs a brain driver`);
        const { metrics } = runCrowd(driver.learner, others, crowd, seeds);
        console.log(crowdLine(name, metrics));
        if (values.out) appendFileSync(resolve(values.out), JSON.stringify({ name, mode: "crowd", rules: values.rules, setup: crowd, seeds: seeds.length, seedBase: base, metrics }) + "\n");
      }
    }
    return;
  }
  console.log(`rules ${values.rules}, ${seeds.length} seeds from ${base}, ${setup.targets} ${setup.movers ? "moving " : ""}targets (low ${setup.lowEnergy}, full ${setup.fullEnergy}), ${setup.seconds} s`);
  for (const spec of positionals) {
    for (const { name, driver } of drivers(spec, values.founders)) {
      const { metrics } = runProbe(driver, setup, seeds);
      console.log(line(name, metrics));
      if (values.out) appendFileSync(resolve(values.out), JSON.stringify({ name, rules: values.rules, setup: { ...setup, movers: undefined, moving: !!setup.movers }, seeds: seeds.length, seedBase: base, metrics }) + "\n");
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
