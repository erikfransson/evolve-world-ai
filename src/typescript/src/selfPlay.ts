// T11 self-play training (t11-design.md): parameter-shared PPO on crowd worlds drawn from a league. One round draws --worlds worlds
// (regime from --regimes, opponents from the league), plays them, runs one Ppo.learn on every main body's samples, records the bodies'
// lives in the league's payoff table and counts one main update (a frozen main snapshot every --snapshot-every updates).
// Usage: node src/selfPlay.ts [--from founder:grazer | file:PATH | pool:N | design:ID] [--rounds 200] [--worlds 4] [--seed 1] [--regimes plains,famine,brawl]
//        [--founders all|none|ID,ID] [--evolved FILE:REALM,FILE:REALM] [--evolved-per 2] [--single] [--crowd N] [--seconds S]
//        [--gamma 0.9997] [--lambda 0.995] [--sample-cap 16384] [--return-norm] [--epochs 2] [--minibatch 256] [--lr 0.003] [--critic-lr 0.003] [--hidden 32]
//        [--every-tick 1] [--food-reward 0] [--energy-shaping 0] [--energy-reward 0] [--poison-cost 0.15] [--kill-reward 0] [--kill-scope all|hunt] [--end-energy 0.5] [--end-bootstrap on|off] [--critic-time on|off] [--hunt-prey LO,HI] [--hunt-decoy LO,HI] [--entropy 0] [--lr-decay 0 --lr-end 1] [--anchor 0] [--widen N] [--rays N --ray-spread S [--ray-length L]] [--log-std-min -1] [--memory-actions off|on] [--critic-warmup 0] [--eval-every 0 --eval-seeds 16 --eval-set founders|validation --best FILE] [--avg-every N --avg-keep K] [--snapshot-every 250] [--threads 1] [--state FILE] [--ckpt N,N --ckpt-dir DIR] [--chunk SECONDS] [--log FILE.jsonl] [--out learner.json]
// --from as rlTrain (founder:ID is a name of public/live-founders.json). The league holds main (trained), the history snapshots and the --founders
// (default all) and --evolved creatures as frozen members; --evolved reads the groups of a saveCreatures.ts output (the first --evolved-per of each realm).
// --single is control C: one main body per world learns, the other main bodies play the same stochastic policy
// as a second group whose samples are dropped, so the world, its end and the payoff rows are those of the shared run.
// --every-tick 1 (default) has the main act every tick on fresh input with only the sampled noise held, as frozen members, t11Bench and Live act;
// 0 holds the whole sampled action for 3 ticks (the first E1 runs). --food-reward W adds W per food bite to the survival reward (0 by default).
// --energy-shaping K adds potential shaping on energy, K x the survival minutes the energy buys a still body (K x perMinute / (60 x STILL_UPKEEP) per unit).
// --energy-reward K adds K x that per unit x (E' - E) per tick instead, a net-energy reward without the potential's holding tax. --poison-cost C is the reward cost per poison bite (0.15). --kill-reward W adds W per kill (0 by default).
// --end-bootstrap off: a body alive at the time cap ends on 0 instead of the critic's V(s_T) (as the single-env path); --critic-time off: the critic does not see the time left
// (a time-blind critic); --end-energy X: the end reward per surviving body, X x min(1, energy / 300) (0.5 by default); --kill-scope hunt: the kill reward is paid only in hunt worlds.
// --hunt-prey LO,HI and --hunt-decoy LO,HI draw each hunt dummy's start energy uniformly from the range (from the world seed) instead of the fixed 20 and 150.
// --crowd and --seconds override the drawn world's body count and episode length (tests, probes). --rounds is the target total over all chunks.
// --state FILE resumes from FILE when it exists and saves there at the end (Ppo, league, rng, counters) and every 25 rounds; it refuses to resume
// when the other settings differ. --ckpt 300,900 --ckpt-dir DIR writes DIR/<n>.json (a learner file for t11Bench) the first round the run's cumulative
// CPU seconds per thread reach n and stops after the last one. --chunk SECONDS stops this invocation after that many wall seconds of rounds.
// --log appends one JSON line per round: updates, samples, main life (mean seconds and share of the episode), food, poison, kills and poison per minute, regimes, opponents, forgetting, cycling.
// --lr-decay N --lr-end F: the policy lr falls linearly from --lr to F x --lr over the first N main updates, then stays (0: constant).
// --log-std-min X floors the policy log-std (default: Ppo's -1; unset keeps old states resumable).
// --widen N grows every hidden layer of the start to N units without changing its outputs (sim/rl/widen.ts); --anchor then holds to the widened start.
// --rays N --ray-spread S [--ray-length L] regrows the start's sight to N rays over S rad (sim/rl/sight.ts): the old rays keep their exact angles, the new ones start with zero weights (an error when the angles cannot be kept). A new --ray-length changes the function.
// Both apply when a run starts, not on resume (the rebuilt start is the anchor target, saved weights replace it) and join the resume settings.
// --memory-actions on samples the memory-target outputs as extra Gaussian actions (own log-std each) and feeds the sample to the engine's memory update,
// so PPO trains those rows without backprop through time; checkpoints still play the mean (the engine's forward). Off (default) leaves them untrained.
// --critic-warmup K: the first K rounds update only the critic (policy and log-std frozen, rollouts still play the policy), for a start that is already trained (a fresh critic gives it bad advantages).
// Main updates and so the lr decay, checks and averaging count policy updates only; the policy's Adam starts at round K+1.
// --anchor C decays the policy weights toward the start genome by lr x C per Adam step (L2-init, against weight growth and drift; 0: off).
// --eval-every N plays the Founders envs (t11Bench part 2, with the mean action) on --eval-seeds seeds disjoint from t11Bench's every N main updates and at the start,
// logs it as heldOut (a line with round 0 for the start) and with --best FILE writes the learner with the best held-out survival so far there. Its CPU counts in cpu.
// --avg-every N --avg-keep K snapshots the weights every N main updates and writes DIR/<n>-avg.json, the mean of the last K snapshots, next to each checkpoint (training is unchanged).
// --eval-set validation checks on the generated Founders-like family of sim/rl/validationEnvs.ts (its own seeds, --eval-seeds per env) instead of the Founders envs (default).
// World seeds are a function of --seed and the world counter (below HELD_BASE), so a run is deterministic and a resumed run equals an uninterrupted one.

import { createCriticOffload } from "./worker/criticHelper.ts";
import type { CriticOffload } from "./sim/rl/criticOffload.ts";
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fail, finiteNumber, loadLibraryFile, loadPoolFile, positiveInt, prepareOut, strictArgs } from "./cliArgs.ts";
import { parseFounders } from "./live/founders.ts";
import { layerSizes, genomeLength } from "./sim/brain.ts";
import { BLANK_ENV, poolLearner } from "./sim/rl/env.ts";
import type { Learner, Library } from "./sim/rl/env.ts";
import { DESIGN_PANEL, designLearner } from "./sim/rl/designPanel.ts";
import { checkLearner, serialiseLearner, withFounders } from "./sim/rl/library.ts";
import { widenLearner } from "./sim/rl/widen.ts";
import { growSight } from "./sim/rl/sight.ts";
import { SURVIVAL_REWARD } from "./sim/rl/crowdRollout.ts";
import { standings } from "./sim/rl/league.ts";
import type { League } from "./sim/rl/league.ts";
import { assertSameSettings } from "./sim/rl/resume.ts";
import { CORE_DEFAULTS, SelfPlayCore, splitBodies } from "./sim/rl/selfplayCore.ts";
import type { CoreOptions, CoreState, CrowdPool, FixedMember, RoundLog } from "./sim/rl/selfplayCore.ts";
import { EVAL_SEED_OFFSET, EVAL_SETS, evalEnvs, evalSeedBase, foundersScores } from "./sim/rl/heldScore.ts";
import type { EvalSet, HeldScore } from "./sim/rl/heldScore.ts";
import { LOG_STD_RANGE } from "./sim/rl/ppo.ts";
import { ALL_REGIMES, REGIMES, configFor, draw } from "./sim/rl/selfplayWorlds.ts";
import type { Regime } from "./sim/rl/selfplayWorlds.ts";
import { parseCkpts, writeFileAtomic } from "./rlResume.ts";
import { loadLearners, scoreEnvs } from "./t11Bench.ts";
import { createLeaguePool } from "./worker/leaguePool.ts";

const FOUNDERS_FILE = fileURLToPath(new URL("../public/live-founders.json", import.meta.url));

export type { CrowdPool, RoundLog };
export { EVAL_SEED_OFFSET, splitBodies };

let heldLibrary: Library | null = null;

// Founders-env (or validation family) scores of a learner on the held-out check's seeds, against the founder rivals as t11Bench plays them.
export async function heldOutScore(l: Learner, seeds: number, threads: number, set: EvalSet = "founders", library?: Library): Promise<HeldScore> {
  const envs = evalEnvs(set);
  const [g] = await scoreEnvs([l], envs, seeds, threads, null, library ?? (heldLibrary ??= loadLibraryFile(undefined)), EVAL_SEED_OFFSET, evalSeedBase(set));
  return foundersScores(g!, envs);
}

// The new options join the resume settings only when set, so states saved before they existed still resume.
const OPTIONAL_DEFAULTS = { widen: 0, rays: 0, raySpread: 0, rayLength: 0, endBootstrap: true, criticTime: true, endEnergy: SURVIVAL_REWARD.endEnergy, huntPrey: undefined, huntDecoy: undefined, killScope: "all", killReward: 0, lrDecay: 0, lrEnd: 1, anchor: 0, evalEvery: 0, evalSeeds: 16, avgEvery: 0, avgKeep: 0, evalSet: "founders", memoryActions: false, criticWarmup: 0 } as const;

export interface SelfPlayOptions extends CoreOptions {
  widen: number; // grow every hidden layer of the start to this many units, function-preservingly (0: as is)
  rays: number; // regrow the start's sight to this many rays over raySpread rad, keeping the old angles (0: as is)
  raySpread: number;
  rayLength: number; // 0: keep the start's
  from: string;
  rounds: number;
  founders: string; // "all", "none" or ids
  evolved: string; // FILE:REALM,...
  evolvedPer: number;
  evalSet: EvalSet; // envs of the held-out check
  best?: string; // file for the best learner by the held-out check
  state?: string;
  ckpt: readonly number[];
  ckptDir?: string;
  chunk: number; // wall seconds, 0: none
  log?: string;
  foundersFile: string;
  pool?: string;
  threads: number;
  quiet?: boolean;
}

export const DEFAULT_OPTIONS: SelfPlayOptions = {
  ...CORE_DEFAULTS, from: "founder:grazer", rounds: 200, founders: "all", evolved: "", evolvedPer: 2, ckpt: [], chunk: 0, foundersFile: FOUNDERS_FILE, threads: 1, evalSet: "founders", widen: 0, rays: 0, raySpread: 0, rayLength: 0,
};

export interface SelfPlayResult {
  logs: RoundLog[];
  rounds: number;
  cpu: number;
  learner: Learner;
  league: League;
  worldCounter: number;
  stopped: "rounds" | "chunk" | "ckpt";
}

export function startLearner(from: string, foundersFile: string, poolFile?: string): Learner {
  const [kind, arg] = from.split(/:(.*)/);
  if (kind === "pool") {
    const pool = loadPoolFile(poolFile) ?? fail("--from pool:N needs a pool file");
    const e = pool[Number(arg)] ?? fail(`no pool entry ${arg}`);
    return poolLearner(BLANK_ENV, e);
  }
  if (kind === "design") {
    const d = DESIGN_PANEL.find((x) => x.id === arg) ?? fail(`no design "${arg}"`);
    return designLearner(d);
  }
  if (kind === "founder") return loadLearners(from, foundersFile)[0]!.learner;
  if (kind === "file") return loadLearners(arg!, foundersFile)[0]!.learner;
  return fail("--from must be founder:ID, file:PATH, pool:N or design:ID");
}

// The start learner, widened and with its sight grown when asked; deterministic in the options, so a resume rebuilds the same start.
function grownStart(o: SelfPlayOptions): Learner {
  const config = configFor(draw("plains", 1));
  let start = startLearner(o.from, o.foundersFile, o.pool);
  if (o.widen > 0) start = widenLearner(start, o.widen, config, o.seed);
  if (o.rays > 0) start = growSight(start, o.rays, o.raySpread, config, o.rayLength > 0 ? o.rayLength : undefined);
  else if (o.raySpread > 0 || o.rayLength > 0) fail("--ray-spread and --ray-length need --rays");
  return start;
}

// Frozen league members from --founders and --evolved (ids founder:ID and evolved:REALM:k).
function fixedMembers(o: SelfPlayOptions): FixedMember[] {
  const out: FixedMember[] = [];
  if (o.founders !== "none") {
    const all = parseFounders(JSON.parse(readFileSync(o.foundersFile, "utf8")));
    const want = o.founders === "all" ? null : o.founders.split(",");
    for (const f of all) if (!want || want.includes(f.id)) out.push({ id: `founder:${f.id}`, role: "founder", learner: { plan: f.plan, genome: f.genome } });
    for (const w of want ?? []) if (!all.some((f) => f.id === w)) fail(`no founder "${w}"`);
  }
  for (const spec of o.evolved.split(",").filter(Boolean)) {
    const at = spec.lastIndexOf(":");
    const file = spec.slice(0, at);
    const realm = spec.slice(at + 1);
    const groups = (JSON.parse(readFileSync(file, "utf8")) as { groups?: Record<string, unknown[]> }).groups ?? {};
    const list = groups[realm] ?? fail(`${file} has no realm "${realm}"`);
    list.slice(0, o.evolvedPer).forEach((c, k) => {
      const l = checkLearner(c, "ecosystem");
      if (typeof l === "string") fail(`${file}:${realm} #${k}: ${l}`);
      else out.push({ id: `evolved:${realm}:${k}`, role: "evolved", learner: l });
    });
  }
  return out;
}

// threads 1 plays inline, more use worker_threads (worker/leaguePool.ts); a pool given by the caller is left open.
export async function runSelfPlay(opts: Partial<SelfPlayOptions> = {}, given?: CrowdPool): Promise<SelfPlayResult> {
  const o: SelfPlayOptions = { ...DEFAULT_OPTIONS, ...opts };
  const pool = given ?? createLeaguePool(o.threads);
  const off = o.threads >= 2 ? createCriticOffload() : null; // the update's critic half runs on its own thread while the league helpers idle
  try {
    return await runRounds(o, pool, off);
  } finally {
    off?.close();
    if (!given) pool.close();
  }
}

async function runRounds(o: SelfPlayOptions, pool: CrowdPool, off: CriticOffload | null): Promise<SelfPlayResult> {
  const start = grownStart(o);
  const glen = (plan: Learner["plan"]): number => genomeLength(layerSizes(configFor(draw("plains", 1)), plan));
  const library = withFounders({}, parseFounders(JSON.parse(readFileSync(o.foundersFile, "utf8")))); // the check's founder rivals are the Live founders, as in t11Bench (an empty library plays random rivals)
  const hooks = {
    score: (l: Learner, seeds: number) => heldOutScore(l, seeds, o.threads, o.evalSet, library),
    onBest: (l: Learner) => { if (o.best) writeFileAtomic(resolve(o.best), JSON.stringify(serialiseLearner(l)) + "\n"); },
  };
  const core = new SelfPlayCore(o, start, fixedMembers(o), pool, hooks);
  core.ppo.setCriticOffload(off);
  const members = core.league.members.map((m) => m.id);
  let cpu = 0;
  const settings: Record<string, unknown> = { ...o, state: undefined, ckpt: undefined, ckptDir: undefined, chunk: undefined, log: undefined, rounds: undefined, quiet: undefined, best: undefined, regimes: [...o.regimes], plan: start.plan, genomeLength: start.genome.length, league: core.league.config, members };
  for (const [k, v] of Object.entries(OPTIONAL_DEFAULTS)) if (settings[k] === v || ((k === "evalSeeds" || k === "evalSet") && !o.evalEvery)) delete settings[k];
  if (o.state && existsSync(o.state)) {
    const saved = JSON.parse(readFileSync(o.state, "utf8")) as CoreState & { settings: unknown; cpu: number };
    const s = saved.settings as { members?: string[] };
    // history snapshots are members too, so the saved list may be longer: compare the fixed part only
    const fixedNow = members.filter((id) => id !== "main" && id !== "exploiter");
    assertSameSettings({ ...s, members: (s.members ?? []).filter((id) => fixedNow.includes(id)) }, { ...settings, members: fixedNow });
    core.load(saved, glen);
    if (o.log && existsSync(o.log)) { // a crash after the log line but before the state save would repeat those rounds
      const keep = readFileSync(o.log, "utf8").split("\n").filter((l) => l && (JSON.parse(l) as { round: number }).round <= core.round);
      writeFileSync(o.log, keep.map((l) => l + "\n").join(""));
    }
    cpu = saved.cpu;
  }
  const save = (): void => {
    if (!o.state) return;
    writeFileAtomic(o.state, JSON.stringify({ settings, ...core.save(), cpu }));
  };
  const writeCkpts = (before: number): void => {
    for (const c of o.ckpt) {
      if (before < c && cpu >= c) {
        mkdirSync(o.ckptDir!, { recursive: true });
        writeFileAtomic(resolve(o.ckptDir!, `${c}.json`), JSON.stringify(serialiseLearner(core.learner())) + "\n");
        const avg = core.averaged();
        if (avg) writeFileAtomic(resolve(o.ckptDir!, `${c}-avg.json`), JSON.stringify(serialiseLearner(avg)) + "\n");
        if (!o.quiet) console.log(`checkpoint ${c} s CPU at round ${core.round} (${cpu.toFixed(0)} s)`);
      }
    }
  };
  const logs: RoundLog[] = [];
  if (o.evalEvery > 0 && core.round === 0) {
    const c0 = process.cpuUsage();
    const r = await core.check();
    const cb = process.cpuUsage(c0);
    cpu += (cb.user + cb.system) / 1e6 / o.threads;
    const line = { round: 0, updates: 0, ...r, cpu };
    if (o.log) appendFileSync(o.log, JSON.stringify(line) + "\n");
    if (!o.quiet) console.log(`held-out at the start: survival ${r.heldOut.survival.toFixed(3)}, food/min ${r.heldOut.foodPerMin.toFixed(1)}`);
  }
  let wallTotal = 0;
  let stopped: SelfPlayResult["stopped"] = "rounds";
  while (core.round < o.rounds) {
    if (o.chunk > 0 && wallTotal >= o.chunk) { stopped = "chunk"; break; }
    if (o.ckpt.length && cpu >= o.ckpt[o.ckpt.length - 1]!) { stopped = "ckpt"; break; }
    const c0 = process.cpuUsage();
    const log = await core.play();
    const cb = process.cpuUsage(c0);
    const before = cpu;
    cpu += (cb.user + cb.system) / 1e6 / o.threads;
    wallTotal += log.wall;
    log.cpu = cpu;
    logs.push(log);
    if (o.log) appendFileSync(o.log, JSON.stringify(log) + "\n");
    if (log.heldOut && !o.quiet) console.log(`held-out after ${log.updates} updates: survival ${log.heldOut.survival.toFixed(3)}${log.best ? " (best)" : ""}`);
    if (!o.quiet && (log.round % 10 === 0 || log.round === 1)) console.log(`round ${log.round}: ${log.samples} samples, main life ${log.mainLife.toFixed(1)} s (${(100 * log.mainLifeShare).toFixed(0)}% of T), poison ${log.poison.toFixed(2)}, ${log.wall.toFixed(1)} s (${cpu.toFixed(0)} s CPU)`);
    writeCkpts(before);
    if (core.round % 25 === 0) save();
  }
  save();
  return { logs, rounds: core.round, cpu, learner: core.learner(), league: core.league, worldCounter: core.save().worldCounter, stopped };
}

const onOff = (name: string, v: string | undefined): boolean => (v === "on" ? true : v === "off" ? false : fail(`--${name} must be on or off, got "${v}"`));
function range(name: string, v: string | undefined): [number, number] | undefined {
  if (v === undefined) return undefined;
  const [lo, hi, ...rest] = v.split(",").map(Number);
  if (rest.length || lo === undefined || hi === undefined || !Number.isFinite(lo) || !Number.isFinite(hi) || lo < 0 || hi < lo) fail(`--${name} must be LO,HI with 0 <= LO <= HI, got "${v}"`);
  return [lo!, hi!];
}

function main(): Promise<void> {
  const { values } = strictArgs({
    options: {
      from: { type: "string", default: DEFAULT_OPTIONS.from }, rounds: { type: "string", default: String(DEFAULT_OPTIONS.rounds) }, worlds: { type: "string", default: String(DEFAULT_OPTIONS.worlds) },
      seed: { type: "string", default: "1" }, regimes: { type: "string", default: REGIMES.join(",") }, founders: { type: "string", default: "all" }, evolved: { type: "string", default: "" },
      "evolved-per": { type: "string", default: "2" }, single: { type: "boolean", default: false }, crowd: { type: "string", default: "0" }, seconds: { type: "string", default: "0" },
      gamma: { type: "string", default: String(DEFAULT_OPTIONS.gamma) }, lambda: { type: "string", default: String(DEFAULT_OPTIONS.lambda) }, "sample-cap": { type: "string", default: String(DEFAULT_OPTIONS.sampleCap) },
      "end-bootstrap": { type: "string", default: "on" }, "critic-time": { type: "string", default: "on" }, "end-energy": { type: "string", default: String(SURVIVAL_REWARD.endEnergy) }, "kill-scope": { type: "string", default: "all" }, "hunt-prey": { type: "string" }, "hunt-decoy": { type: "string" },
      "return-norm": { type: "boolean", default: false }, "every-tick": { type: "string", default: "1" }, "food-reward": { type: "string", default: "0" }, "kill-reward": { type: "string", default: "0" }, "energy-shaping": { type: "string", default: "0" }, "energy-reward": { type: "string", default: "0" }, "poison-cost": { type: "string", default: String(SURVIVAL_REWARD.poisonCost) }, epochs: { type: "string", default: "2" }, minibatch: { type: "string", default: "256" }, lr: { type: "string", default: String(DEFAULT_OPTIONS.lr) },
      "critic-lr": { type: "string", default: String(DEFAULT_OPTIONS.criticLr) }, hidden: { type: "string", default: "32" }, entropy: { type: "string", default: "0" },
      "lr-decay": { type: "string", default: "0" }, "lr-end": { type: "string", default: "1" }, anchor: { type: "string", default: "0" }, widen: { type: "string", default: "0" }, rays: { type: "string", default: "0" }, "ray-spread": { type: "string", default: "0" }, "ray-length": { type: "string", default: "0" }, "log-std-min": { type: "string" }, "memory-actions": { type: "string", default: "off" }, "critic-warmup": { type: "string", default: "0" }, "eval-every": { type: "string", default: "0" }, "eval-seeds": { type: "string", default: "16" }, "eval-set": { type: "string", default: "founders" }, best: { type: "string" },
      "avg-every": { type: "string", default: "0" }, "avg-keep": { type: "string", default: "0" }, "snapshot-every": { type: "string", default: "250" }, threads: { type: "string", default: "1" }, state: { type: "string" }, ckpt: { type: "string" }, "ckpt-dir": { type: "string" },
      chunk: { type: "string", default: "0" }, log: { type: "string" }, out: { type: "string" }, "founders-file": { type: "string" }, pool: { type: "string" },
    },
  });
  const regimes = values.regimes!.split(",") as Regime[];
  for (const r of regimes) if (!ALL_REGIMES.includes(r)) fail(`unknown regime "${r}" (${ALL_REGIMES.join(", ")})`);
  const ckpt = parseCkpts(values.ckpt, false);
  if (typeof ckpt === "string") fail(ckpt);
  if ((ckpt as number[]).length && !values["ckpt-dir"]) fail("--ckpt needs --ckpt-dir");
  prepareOut(values.state);
  prepareOut(values.log);
  prepareOut(values.out);
  prepareOut(values.best);
  const opts: Partial<SelfPlayOptions> = {
    from: values.from, rounds: positiveInt("rounds", values.rounds), worlds: positiveInt("worlds", values.worlds), seed: positiveInt("seed", values.seed, 0), regimes, founders: values.founders, evolved: values.evolved,
    evolvedPer: positiveInt("evolved-per", values["evolved-per"]), single: values.single, crowd: positiveInt("crowd", values.crowd, 0), seconds: finiteNumber("seconds", values.seconds, 0),
    gamma: finiteNumber("gamma", values.gamma, 0, 1), lambda: finiteNumber("lambda", values.lambda, 0, 1), sampleCap: positiveInt("sample-cap", values["sample-cap"], 0), returnNorm: values["return-norm"],
    everyTick: values["every-tick"] === "1" ? true : values["every-tick"] === "0" ? false : fail(`--every-tick must be 0 or 1, got "${values["every-tick"]}"`), foodReward: finiteNumber("food-reward", values["food-reward"], 0), killReward: finiteNumber("kill-reward", values["kill-reward"], 0), energyShaping: finiteNumber("energy-shaping", values["energy-shaping"], 0), energyReward: finiteNumber("energy-reward", values["energy-reward"], 0), poisonCost: finiteNumber("poison-cost", values["poison-cost"], 0),
    endBootstrap: onOff("end-bootstrap", values["end-bootstrap"]), criticTime: onOff("critic-time", values["critic-time"]), endEnergy: finiteNumber("end-energy", values["end-energy"], 0),
    killScope: values["kill-scope"] === "all" || values["kill-scope"] === "hunt" ? values["kill-scope"] : fail(`--kill-scope must be all or hunt, got "${values["kill-scope"]}"`),
    huntPrey: range("hunt-prey", values["hunt-prey"]), huntDecoy: range("hunt-decoy", values["hunt-decoy"]),
    epochs: positiveInt("epochs", values.epochs), minibatch: positiveInt("minibatch", values.minibatch), lr: finiteNumber("lr", values.lr, Number.MIN_VALUE), criticLr: finiteNumber("critic-lr", values["critic-lr"], Number.MIN_VALUE),
    hidden: positiveInt("hidden", values.hidden), entropy: finiteNumber("entropy", values.entropy, 0),
    lrDecay: positiveInt("lr-decay", values["lr-decay"], 0), lrEnd: finiteNumber("lr-end", values["lr-end"], Number.MIN_VALUE, 1), anchor: finiteNumber("anchor", values.anchor, 0), widen: positiveInt("widen", values.widen, 0), rays: positiveInt("rays", values.rays, 0), raySpread: finiteNumber("ray-spread", values["ray-spread"], 0), rayLength: finiteNumber("ray-length", values["ray-length"], 0), ...(values["log-std-min"] !== undefined ? { logStdMin: finiteNumber("log-std-min", values["log-std-min"], LOG_STD_RANGE[0], LOG_STD_RANGE[1]) } : {}),
    memoryActions: onOff("memory-actions", values["memory-actions"]), criticWarmup: positiveInt("critic-warmup", values["critic-warmup"], 0),
    evalEvery: positiveInt("eval-every", values["eval-every"], 0), evalSeeds: positiveInt("eval-seeds", values["eval-seeds"]), evalSet: (EVAL_SETS as readonly string[]).includes(values["eval-set"]!) ? (values["eval-set"] as EvalSet) : fail(`--eval-set must be ${EVAL_SETS.join(" or ")}`), best: values.best, snapshotEvery: positiveInt("snapshot-every", values["snapshot-every"]), avgEvery: positiveInt("avg-every", values["avg-every"], 0), avgKeep: positiveInt("avg-keep", values["avg-keep"], 0),
    threads: positiveInt("threads", values.threads), state: values.state, ckpt: ckpt as number[], ckptDir: values["ckpt-dir"], chunk: finiteNumber("chunk", values.chunk, 0), log: values.log, pool: values.pool,
    ...(values["founders-file"] ? { foundersFile: values["founders-file"] } : {}),
  };
  return runSelfPlay(opts).then((r) => {
    const last = r.logs[r.logs.length - 1];
    console.log(`${r.stopped}: ${r.rounds} rounds, ${r.league.mainUpdates} main updates, ${r.cpu.toFixed(0)} s CPU${last ? `, main life ${last.mainLife.toFixed(1)} s` : ""}`);
    console.log("standings", standings(r.league).filter((s) => s.met).map((s) => `${s.id} ${s.w.toFixed(2)}`).join(", "));
    if (values.out) writeFileSync(resolve(values.out), JSON.stringify(serialiseLearner(r.learner)) + "\n");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
