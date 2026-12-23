// Scores creatures on a held-out transfer battery: Live-like "bigger" envs, a few small forager envs and one long Live-like episode,
// on seeds that never met training, reporting survival, food and poison per minute alive and end energy (not the training reward).
// Usage: node src/rlTransfer.ts --from panel [--from panel:DIR | founders | founder:Grazer | random:1 | pool:N | file:creature.json | learner:PATH] [--seeds 64]
//        [--threads 2] [--pool FILE] [--library FILE] [--founders FILE] [--label NAME] [--out transfer.json] [--baseline transfer-base.json [--baseline-name NAME]]
// The other --from kinds are those of rlTrain. panel is the 8 untrained designs of designPanel.ts; panel:DIR the same designs with weights read from DIR/<design id>.json (rlPanelTrain.ts output).
// --baseline pairs every genome with the baseline genome of the same name (else the first, or --baseline-name): paired t over seeds,
// mean over envs, per design, then min, median and max over designs.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, relative, resolve } from "node:path";
import { DEFAULT_FOUNDERS, DEFAULT_LIBRARY, DEFAULT_POOL, fail, loadLibraryFile, loadPoolFile, positiveInt, prepareOut, strictArgs } from "./cliArgs.ts";
import { allFounders, readLearner, resolveLearner } from "./learnerSpec.ts";
import type { Named } from "./learnerSpec.ts";
import { scoreEnvs } from "./rlScore.ts";
import { DESIGN_PANEL, designLearner } from "./sim/rl/designPanel.ts";
import { METRICS, TRANSFER_BASE, batteryEnvs, median, pairedDifference, summarise } from "./sim/rl/transfer.ts";
import type { Ci, GenomeResult, Metric } from "./sim/rl/transfer.ts";

type Row = Record<Metric, number>;

const fileHash = (path: string): string | null => (existsSync(path) ? createHash("sha1").update(readFileSync(path)).digest("hex").slice(0, 12) : null);

async function main(): Promise<void> {
  const { values } = strictArgs({
    options: {
      from: { type: "string", multiple: true },
      seeds: { type: "string", default: "64" },
      threads: { type: "string", default: "2" },
      pool: { type: "string" },
      library: { type: "string" },
      founders: { type: "string", default: relative("", DEFAULT_FOUNDERS) },
      out: { type: "string" },
      label: { type: "string", default: "" },
      baseline: { type: "string" },
      "baseline-name": { type: "string" },
    },
  });
  const count = positiveInt("seeds", values.seeds, 2), threads = positiveInt("threads", values.threads);
  const specs = values.from?.length ? values.from : fail("give at least one --from (founders, founder:NAME, random:SEED, pool:N, file:PATH)");
  const pool = loadPoolFile(values.pool), library = loadLibraryFile(values.library);
  prepareOut(values.out);

  const named = specs.flatMap((spec): Named[] => {
    const [kind, arg = ""] = spec.split(/:(.*)/);
    if (kind === "panel") return DESIGN_PANEL.map((design) => ({ name: design.id, ...(arg ? { source: spec, learner: readLearner(resolve(arg, `${design.id}.json`)).learner } : { source: "panel (untrained)", learner: designLearner(design) }) }));
    if (kind === "learner") return [{ name: basename(arg, ".json"), source: arg, learner: readLearner(resolve(arg)).learner }];
    return kind === "founders" ? allFounders(values.founders) : [resolveLearner(spec, { pool, founders: values.founders })];
  });

  const envs = batteryEnvs();
  const groups = Object.fromEntries(envs.map((e) => [e.env.id, e.group]));
  const t0 = performance.now();
  const scored = await scoreEnvs(named.map((n) => n.learner), envs, count, threads, pool, library);
  const wall = (performance.now() - t0) / 1000;
  const results: GenomeResult[] = scored.map((r, g) => ({ ...r, name: named[g]!.name, source: named[g]!.source }));
  const f = (x: number, d = 2): string => x.toFixed(d);
  const sum = results.map((r) => ({ name: r.name, ...summarise(r, groups) }));
  console.log(`transfer battery${values.label ? ` [${values.label}]` : ""}: ${named.length} genomes x ${envs.length} envs x ${count} seeds (base ${TRANSFER_BASE}), ${threads} threads, ${f(wall, 1)} s wall`);
  console.log("scope small = competence (food, poison, time to first food); bigger and long = Live-like survival. Means over envs and seeds.");
  const cols: [string, Metric, number][] = [["survival", "survival", 2], ["died", "died", 2], ["food/min", "foodPerMin", 2], ["poison/min", "poisonPerMin", 2], ["first s", "firstFood", 1], ["clear s", "clearTime", 1], ["poisonE", "poisonEnergy", 1], ["endE", "energy", 1]];
  const line = (a: string[]): string => a.map((x, i) => (i < 2 ? x.padEnd(i ? 8 : 16) : x.padStart(10))).join(" ");
  console.log(line(["genome", "scope", ...cols.map((c) => c[0])]));
  const scopes = (s: (typeof sum)[number]): [string, Row][] => [["all", s.all], ...Object.entries(s.byGroup)] as [string, Row][];
  const rowOf = (name: string, scope: string, m: Row): string => line([name, scope, ...cols.map(([, k, d]) => f(m[k], d))]);
  for (const s of sum) for (const [scope, m] of scopes(s)) console.log(rowOf(s.name, scope, m));
  if (sum.length >= 3) {
    console.log("spread over genomes:");
    for (const scope of ["all", ...Object.keys(sum[0]!.byGroup)]) {
      const at = (s: (typeof sum)[number]): Row => (scope === "all" ? s.all : s.byGroup[scope]!);
      for (const [label, agg] of [["min", Math.min], ["median", median], ["max", Math.max]] as const) {
        console.log(rowOf(label, scope, Object.fromEntries(METRICS.map((k) => [k, agg(...sum.map((s) => at(s)[k]))])) as Row));
      }
    }
  }

  let paired: { genome: string; baseline: string; diff: ReturnType<typeof pairedDifference> }[] | undefined;
  if (values.baseline) {
    const base = JSON.parse(readFileSync(resolve(values.baseline), "utf8")) as { seedBase: number; seedCount: number; genomes: GenomeResult[] };
    if (base.seedBase !== TRANSFER_BASE) fail("baseline used other seeds");
    const fallback = (values["baseline-name"] ? base.genomes.find((x) => x.name === values["baseline-name"]) : base.genomes[0]) ?? fail("baseline genome not found");
    paired = results.map((r) => {
      const b = base.genomes.find((x) => x.name === r.name) ?? fallback;
      return { genome: r.name, baseline: b.name, diff: pairedDifference(r, b, groups) };
    });
    const ci = (c: Ci, d: number): string => `${c.mean >= 0 ? "+" : ""}${f(c.mean, d)} [${f(c.lo, d)}, ${f(c.hi, d)}]`;
    console.log(`\npaired difference to baseline ${values.baseline} (paired over ${Math.min(count, base.seedCount)} seeds, mean over envs, 95% CI)`);
    const pcols = cols.slice(0, 6).filter((c) => c[1] !== "died");
    for (const scope of ["all", "small", "bigger", "long"]) {
      console.log(`scope ${scope}: ${pcols.map((c) => c[0]).join(" | ")}`);
      for (const p of paired) {
        const d = scope === "all" ? p.diff.all : p.diff.byGroup[scope];
        if (d) console.log(`  ${p.genome.padEnd(16)} ${pcols.map(([, k, dd]) => ci(d[k], dd === 1 ? 1 : 2)).join(" | ")}`);
      }
      if (paired.length >= 3) {
        for (const [, k] of pcols) {
          const ms = paired.map((p) => (scope === "all" ? p.diff.all : p.diff.byGroup[scope]!)[k].mean);
          const up = paired.filter((p) => (scope === "all" ? p.diff.all : p.diff.byGroup[scope]!)[k].lo > 0).length;
          const down = paired.filter((p) => (scope === "all" ? p.diff.all : p.diff.byGroup[scope]!)[k].hi < 0).length;
          console.log(`  ${k.padEnd(13)} over designs: min ${f(Math.min(...ms), 3)}, median ${f(median(...ms), 3)}, max ${f(Math.max(...ms), 3)}; CI above 0 in ${up}, below 0 in ${down} of ${paired.length}`);
        }
      }
    }
  }
  if (values.out) {
    const out = { format: "evolve-transfer-battery", version: 1, label: values.label, assets: { pool: fileHash(values.pool ?? DEFAULT_POOL), library: fileHash(values.library ?? DEFAULT_LIBRARY) }, seedBase: TRANSFER_BASE, seedCount: count, wallSeconds: wall, threads, envs: envs.map((e) => ({ id: e.env.id, group: e.group })), metrics: METRICS, genomes: results, summary: sum, paired };
    writeFileSync(resolve(values.out), JSON.stringify(out, (_, v) => (typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v)) + "\n"); // 4 decimals keep the file small
  }
}

await main();
