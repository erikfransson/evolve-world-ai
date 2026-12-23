// The creature a command-line argument names, in one place for the RL commands: --from KIND:ARG (rlTrain, rlGrad, rlProof, rlTransfer, selfPlay)
// and LEARNER (t11Bench, t11Panel, aggrBench, avgLearners).

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { DEFAULT_FOUNDERS, fail, randomSeed } from "./cliArgs.ts";
import { CREATURE_FORMAT, KINDS, fileLearner, parseCreatureFile } from "./sim/rl/creatureFile.ts";
import { DESIGN_PANEL, designLearner } from "./sim/rl/designPanel.ts";
import { poolLearner, randomLearner } from "./sim/rl/env.ts";
import type { EnvSpec, Learner } from "./sim/rl/env.ts";
import { checkLearner } from "./sim/rl/library.ts";
import type { PoolEntry } from "./sim/seedPool.ts";

export interface Named {
  name: string;
  source: string;
  learner: Learner;
}

type Slot = Pick<EnvSpec, "id" | "world" | "role">; // what the creature will play as
const FORAGER: Slot = { id: "the Ecosystem", world: "ecosystem", role: 0 };

function checked(name: string, data: unknown, world: EnvSpec["world"]): Learner {
  const l = checkLearner(data, world);
  return typeof l === "string" ? fail(`${name}: ${l}`) : l;
}

// A {plan, genome} file (rlTrain, rlGrad or selfPlay output, named after the file) or a creature file (Arena "Save", under its own name, of the slot's kind).
export function readLearner(path: string, slot = FORAGER): { name: string; learner: Learner } {
  if (!existsSync(path)) fail(`${path} does not exist`);
  const data = JSON.parse(readFileSync(path, "utf8")) as { format?: unknown } | null;
  if (data?.format !== CREATURE_FORMAT) return { name: basename(path, ".json"), learner: checked(path, data, slot.world) };
  const file = parseCreatureFile(data);
  if (typeof file === "string") return fail(`${path}: ${file}`);
  if (KINDS[file.kind].world !== slot.world || KINDS[file.kind].role !== slot.role) fail(`${path}: a ${file.kind} cannot play in ${slot.id}`);
  return { name: file.name, learner: fileLearner(file) };
}

// Every founder of a founders file, checked.
export function allFounders(file = DEFAULT_FOUNDERS): Named[] {
  return founderEntries(file).map((f) => ({ name: String(f.name), source: file, learner: checked(String(f.name), f, "ecosystem") }));
}
const founderEntries = (file: string): { id?: string; name?: string }[] => (JSON.parse(readFileSync(file, "utf8")) as { founders?: { id?: string; name?: string }[] }).founders ?? [];

// One founder by its id, or by its name in any case.
export function founderLearner(want: string, file = DEFAULT_FOUNDERS): Named {
  const list = founderEntries(file);
  const f = list.find((x) => x.id === want) ?? list.find((x) => x.name?.toLowerCase() === want.toLowerCase()) ?? fail(`no founder "${want}" in ${file}`);
  return { name: String(f.name), source: file, learner: checked(want, f, "ecosystem") };
}

// pool:N, random[:SEED], founder:ID or NAME, design:ID (or the start of one, as p3) or file:PATH.
export function resolveLearner(spec: string, ctx: { slot?: Slot; pool: readonly PoolEntry[] | null; founders?: string }): Named {
  const [kind, arg] = spec.split(/:(.*)/), slot = ctx.slot ?? FORAGER;
  const named = (learner: Learner): Named => ({ name: spec, source: spec, learner });
  if (kind === "random") return named(randomLearner(slot, randomSeed(arg)));
  if (arg) {
    if (kind === "pool") {
      const pool = ctx.pool ?? fail(`${spec} needs a pool file`);
      return named(poolLearner(slot, pool[Number(arg)] ?? fail(`no pool entry ${arg}, the pool has 0 to ${pool.length - 1}`)));
    }
    if (kind === "founder") return founderLearner(arg, ctx.founders);
    if (kind === "design") return named(designLearner(DESIGN_PANEL.find((d) => d.id.startsWith(arg)) ?? fail(`no design "${arg}", one of ${DESIGN_PANEL.map((d) => d.id).join(", ")}`)));
    if (kind === "file") return { source: arg, ...readLearner(resolve(arg), slot) };
  }
  return fail(`unknown creature "${spec}", give pool:N, random:SEED, founder:NAME, design:ID or file:PATH`);
}

// The LEARNER arguments: founder:NAME, a directory (every *.json but *.meta.json, numeric names in numeric order), or a file.
export function loadLearners(spec: string, foundersFile: string): Named[] {
  if (spec.startsWith("founder:")) return [{ ...founderLearner(spec.slice(8), foundersFile), name: spec }];
  const path = resolve(spec);
  if (!existsSync(path)) fail(`${spec} does not exist`);
  if (!statSync(path).isDirectory()) return [{ name: spec, source: path, learner: readLearner(path).learner }];
  const files = readdirSync(path).filter((f) => f.endsWith(".json") && !f.endsWith(".meta.json"));
  files.sort((a, b) => (parseInt(a, 10) - parseInt(b, 10)) || a.localeCompare(b));
  if (files.length === 0) fail(`${spec} holds no learner files`);
  return files.map((f) => ({ name: `${spec.replace(/\/$/, "")}/${basename(f, ".json")}`, source: resolve(path, f), learner: readLearner(resolve(path, f)).learner }));
}

// The --baseline learner: one learner, so a directory of several fails instead of quietly taking its first file.
export function baselineOf(spec: string, foundersFile: string): Named {
  const all = loadLearners(spec, foundersFile);
  return all.length === 1 ? all[0]! : fail(`--baseline ${spec} holds ${all.length} learners, give one`);
}
