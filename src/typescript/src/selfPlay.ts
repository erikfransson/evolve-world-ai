// T11 self-play training (t11-design.md): parameter-shared PPO on crowd worlds drawn from a league. One round draws --worlds worlds
// (regime from --regimes, opponents from the league), plays them, runs one Ppo.learn on every main body's samples, records the bodies'
// lives in the league's payoff table and counts one main update (a frozen main snapshot every --snapshot-every updates).
// Usage: node src/selfPlay.ts [--from founder:grazer | file:PATH | pool:N | design:ID] [--rounds 200] [--worlds 4] [--seed 1] [--regimes plains,famine,brawl]
//        [--founders all|none|ID,ID] [--evolved FILE:REALM,FILE:REALM] [--evolved-per 2] [--single] [--crowd N] [--seconds S]
//        [--gamma 0.9997] [--lambda 0.995] [--sample-cap 16384] [--return-norm] [--epochs 2] [--minibatch 256] [--lr 0.003] [--critic-lr 0.003] [--hidden 32]
//        [--every-tick 1] [--food-reward 0] [--energy-shaping 0] [--energy-reward 0] [--poison-cost 0.15] [--kill-reward 0] [--entropy 0] [--lr-decay 0 --lr-end 1] [--anchor 0] [--eval-every 0 --eval-seeds 16 --best FILE] [--snapshot-every 250] [--threads 1] [--state FILE] [--ckpt N,N --ckpt-dir DIR] [--chunk SECONDS] [--log FILE.jsonl] [--out learner.json]
// --from as rlTrain (founder:ID is a name of public/live-founders.json). The league holds main (trained), the history snapshots and the --founders
// (default all) and --evolved creatures as frozen members; --evolved reads the groups of a saveCreatures.ts output (the first --evolved-per of each realm).
// --single is control C: one main body per world learns, the other main bodies play the same stochastic policy
// as a second group whose samples are dropped, so the world, its end and the payoff rows are those of the shared run.
// --every-tick 1 (default) has the main act every tick on fresh input with only the sampled noise held, as frozen members, t11Bench and Live act;
// 0 holds the whole sampled action for 3 ticks (the first E1 runs). --food-reward W adds W per food bite to the survival reward (0 by default).
// --energy-shaping K adds potential shaping on energy, K x the survival minutes the energy buys a still body (K x perMinute / (60 x STILL_UPKEEP) per unit).
// --energy-reward K adds K x that per unit x (E' - E) per tick instead, a net-energy reward without the potential's holding tax. --poison-cost C is the reward cost per poison bite (0.15). --kill-reward W adds W per kill (0 by default).
// --crowd and --seconds override the drawn world's body count and episode length (tests, probes). --rounds is the target total over all chunks.
// --state FILE resumes from FILE when it exists and saves there at the end (Ppo, league, rng, counters) and every 25 rounds; it refuses to resume
// when the other settings differ. --ckpt 300,900 --ckpt-dir DIR writes DIR/<n>.json (a learner file for t11Bench) the first round the run's cumulative
// CPU seconds per thread reach n and stops after the last one. --chunk SECONDS stops this invocation after that many wall seconds of rounds.
// --log appends one JSON line per round: updates, samples, main life (mean seconds and share of the episode), food, poison, kills and poison per minute, regimes, opponents, forgetting, cycling.
// --lr-decay N --lr-end F: the policy lr falls linearly from --lr to F x --lr over the first N main updates, then stays (0: constant).
// --anchor C decays the policy weights toward the start genome by lr x C per Adam step (L2-init, against weight growth and drift; 0: off).
// --eval-every N plays the Founders envs (t11Bench part 2, with the mean action) on --eval-seeds seeds disjoint from t11Bench's every N main updates and at the start,
// logs it as heldOut (a line with round 0 for the start) and with --best FILE writes the learner with the best held-out survival so far there. Its CPU counts in cpu.
// World seeds are a function of --seed and the world counter (below HELD_BASE), so a run is deterministic and a resumed run equals an uninterrupted one.

import { createCriticOffload } from "./worker/criticHelper.ts";
import type { CriticOffload } from "./sim/rl/criticOffload.ts";
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fail, finiteNumber, loadPoolFile, positiveInt, prepareOut, strictArgs } from "./cliArgs.ts";
import { parseFounders } from "./live/founders.ts";
import { layerSizes, genomeLength } from "./sim/brain.ts";
import { createRng, deriveSeed } from "./sim/rng.ts";
import { BLANK_ENV, poolLearner } from "./sim/rl/env.ts";
import type { Learner } from "./sim/rl/env.ts";
import { DESIGN_PANEL, designLearner } from "./sim/rl/designPanel.ts";
import { checkLearner, serialiseLearner } from "./sim/rl/library.ts";
import { SURVIVAL_REWARD } from "./sim/rl/crowdRollout.ts";
import type { BodyRollout, CrowdPolicy } from "./sim/rl/crowdRollout.ts";
import { addFixed, createLeague, cyclingIndex, drawWorld, forgettingIndex, loadLeague, memberById, recordUpdates, recordWorld, saveLeague, setTrained, standings } from "./sim/rl/league.ts";
import type { BodyRow, League, LeagueConfig } from "./sim/rl/league.ts";
import { LONG_HORIZON_GAMMA, Ppo } from "./sim/rl/ppo.ts";
import type { PpoOptions } from "./sim/rl/ppo.ts";
import { assertSameSettings } from "./sim/rl/resume.ts";
import { HELD_BASE } from "./sim/rl/trainer.ts";
import { ALL_REGIMES, DUMMY, REGIMES, STILL_UPKEEP, buildWorld, configFor, draw, dummiesOf, placeGroups } from "./sim/rl/selfplayWorlds.ts";
import type { GroupSpec, Regime } from "./sim/rl/selfplayWorlds.ts";
import { parseCkpts, writeFileAtomic } from "./rlResume.ts";
import { foundersEnvs, foundersScores, loadLearners, scoreEnvs } from "./t11Bench.ts";
import type { Scores } from "./t11Bench.ts";
import { createLeaguePool } from "./worker/leaguePool.ts";
import type { CrowdJob, LeaguePool } from "./worker/leaguePool.ts";

const FOUNDERS_FILE = fileURLToPath(new URL("../public/live-founders.json", import.meta.url));

export type CrowdPool = LeaguePool;

export const EVAL_SEED_OFFSET = 10_000; // held-out checks use transfer seeds from here on, t11Bench the first --seeds

// Founders-env scores of a learner on the held-out check's seeds.
export async function heldOutScore(l: Learner, seeds: number, threads: number): Promise<Scores> {
  const envs = foundersEnvs();
  const [g] = await scoreEnvs([l], envs, seeds, threads, null, {}, EVAL_SEED_OFFSET);
  return foundersScores(g!, envs);
}

// The new options join the resume settings only when set, so states saved before they existed still resume.
const OPTIONAL_DEFAULTS = { killReward: 0, lrDecay: 0, lrEnd: 1, anchor: 0, evalEvery: 0, evalSeeds: 16 } as const;

export interface SelfPlayOptions {
  from: string;
  rounds: number;
  worlds: number;
  seed: number;
  regimes: readonly Regime[];
  founders: string; // "all", "none" or ids
  evolved: string; // FILE:REALM,...
  evolvedPer: number;
  single: boolean;
  crowd: number; // 0: as drawn
  seconds: number; // 0: as drawn
  gamma: number;
  lambda: number;
  sampleCap: number;
  returnNorm: boolean;
  everyTick: boolean;
  foodReward: number;
  killReward: number;
  energyShaping: number;
  energyReward: number;
  poisonCost: number;
  epochs: number;
  minibatch: number;
  lr: number;
  criticLr: number;
  hidden: number;
  entropy: number;
  lrDecay: number; // main updates over which the lr falls to lrEnd x lr, 0: constant
  lrEnd: number;
  anchor: number;
  evalEvery: number; // main updates between held-out checks, 0: none
  evalSeeds: number;
  best?: string; // file for the best learner by the held-out check
  snapshotEvery: number;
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
  from: "founder:grazer", rounds: 200, worlds: 4, seed: 1, regimes: REGIMES, founders: "all", evolved: "", evolvedPer: 2, single: false, crowd: 0, seconds: 0,
  gamma: LONG_HORIZON_GAMMA, lambda: 0.995, sampleCap: 16384, returnNorm: false, everyTick: true, foodReward: 0, killReward: 0, energyShaping: 0, energyReward: 0, poisonCost: SURVIVAL_REWARD.poisonCost, epochs: 2, minibatch: 256, lr: 3e-3, criticLr: 3e-3, hidden: 32, entropy: 0,
  lrDecay: 0, lrEnd: 1, anchor: 0, evalEvery: 0, evalSeeds: 16, snapshotEvery: 250, ckpt: [], chunk: 0, foundersFile: FOUNDERS_FILE, threads: 1,
};

export interface RoundLog {
  round: number;
  updates: number; // main updates so far
  worlds: number;
  samples: number;
  bodies: number; // learning bodies
  mainLife: number; // mean seconds lived by the main's bodies
  mainLifeShare: number; // the same as a share of each episode, so regimes of different length compare
  learnLife: number; // mean seconds lived by the bodies that learned (equals mainLife unless --single)
  food: number; // mean food bites per main body
  foodPerMin: number; // main bodies' food bites over their summed minutes lived
  thrust: number; // mean sampled thrust (tanh) of the learning bodies' decisions
  brake: number; // share of those decisions with thrust below -0.5
  killsPerMin: number; // main bodies' kills over their summed minutes lived (watch for kill farming)
  poisonPerMin: number;
  poison: number; // mean poison bites per main body
  regimes: Record<string, number>;
  opponents: Record<string, number>; // bodies per opponent member
  train: number; // mean return of the learning bodies
  kl: number;
  lr: number; // policy lr of this update
  logStd: number[];
  explainedVar: number; // critic on this update's returns, before the update
  clipFrac: number;
  gradNorm: number;
  saturated: number[]; // share of hidden units with |activation| > SAT_ACT, per hidden layer
  thetaNorm: number; // L2 norm of the policy weights after the update
  learnSec: number; // wall seconds of the update
  playSec: number; // wall seconds of the worlds' play (pool.play)
  evalSec: number; // wall seconds of the held-out check this round (0 when none)
  heldOut?: Scores; // the held-out check after this update (--eval-every)
  best?: boolean; // that check is the best so far (written to --best)
  forgetting: number;
  cycling: number;
  snapshot: string | null;
  cpu: number; // cumulative CPU seconds per thread
  wall: number; // seconds of this round
}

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

// Frozen league members from --founders and --evolved (ids founder:ID and evolved:REALM:k).
function fixedMembers(o: SelfPlayOptions): { id: string; role: "founder" | "evolved"; learner: Learner }[] {
  const out: { id: string; role: "founder" | "evolved"; learner: Learner }[] = [];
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

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

// Splits a drawn world's bodies: main takes selfShare of them (at least 1), the opponents share the rest (each at least 1, extra opponents dropped).
export function splitBodies(crowd: number, selfShare: number, opponents: readonly string[]): { main: number; counts: number[] } {
  const k = Math.min(opponents.length, crowd - 1);
  if (k <= 0) return { main: crowd, counts: [] };
  const main = Math.max(1, Math.min(crowd - k, Math.round(crowd * selfShare)));
  const rest = crowd - main;
  return { main, counts: Array.from({ length: k }, (_, i) => Math.floor(rest / k) + (i < rest % k ? 1 : 0)) };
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
  const start = startLearner(o.from, o.foundersFile, o.pool);
  const sizes = layerSizes(configFor(draw("plains", 1)), start.plan);
  const glen = (plan: Learner["plan"]): number => genomeLength(layerSizes(configFor(draw("plains", 1)), plan));
  if (start.genome.length !== genomeLength(sizes)) throw new Error("the start's genome does not fit its plan");
  const lcfg: Partial<LeagueConfig> = { snapshotEvery: o.snapshotEvery };
  const league = createLeague(lcfg);
  setTrained(league, "main", start);
  for (const m of fixedMembers(o)) addFixed(league, m.id, m.role, m.learner);
  if (o.evalEvery > 0 && o.evalSeeds < 1) throw new Error("--eval-seeds must be at least 1");
  if (!(o.lrEnd > 0 && o.lrEnd <= 1)) throw new Error("--lr-end must be in (0, 1]");
  const ppoOptions: Partial<PpoOptions> = { epochs: o.epochs, minibatch: o.minibatch, lr: o.lr, criticLr: o.criticLr, criticHidden: o.hidden, entropy: o.entropy, sampleCap: o.sampleCap, returnNorm: o.returnNorm, repeat: 3, diag: true, ...(o.anchor ? { anchor: o.anchor } : {}) };
  const ppo = new Ppo([BLANK_ENV], start, sizes, ppoOptions, o.seed, null, null);
  ppo.setCriticOffload(off);
  const rng = createRng(deriveSeed(o.seed, 0x5e1f));
  let worldCounter = 0;
  let round = 0;
  let cpu = 0;
  let live = league;
  const settings: Record<string, unknown> = { ...o, state: undefined, ckpt: undefined, ckptDir: undefined, chunk: undefined, log: undefined, rounds: undefined, quiet: undefined, best: undefined, regimes: [...o.regimes], plan: start.plan, genomeLength: start.genome.length, league: league.config, members: league.members.map((m) => m.id) as string[] };
  for (const [k, v] of Object.entries(OPTIONAL_DEFAULTS)) if (settings[k] === v || (k === "evalSeeds" && !o.evalEvery)) delete settings[k];
  let best: number | null = null; // best held-out survival so far
  if (o.state && existsSync(o.state)) {
    const saved = JSON.parse(readFileSync(o.state, "utf8")) as { settings: unknown; ppo: Parameters<Ppo["load"]>[0]; league: unknown; rng: number; worldCounter: number; round: number; cpu: number; best?: number | null };
    const s = saved.settings as { members?: string[] };
    // history snapshots are members too, so the saved list may be longer: compare the fixed part only
    const fixedNow = (settings.members as string[]).filter((id) => id !== "main" && id !== "exploiter");
    assertSameSettings({ ...s, members: (s.members ?? []).filter((id) => fixedNow.includes(id)) }, { ...settings, members: fixedNow });
    live = loadLeague(saved.league, glen);
    ppo.load(saved.ppo);
    rng.state = saved.rng;
    worldCounter = saved.worldCounter;
    round = saved.round;
    if (o.log && existsSync(o.log)) { // a crash after the log line but before the state save would repeat those rounds
      const keep = readFileSync(o.log, "utf8").split("\n").filter((l) => l && (JSON.parse(l) as { round: number }).round <= round);
      writeFileSync(o.log, keep.map((l) => l + "\n").join(""));
    }
    cpu = saved.cpu;
    best = saved.best ?? null;
  }
  const save = (): void => {
    if (!o.state) return;
    writeFileAtomic(o.state, JSON.stringify({ settings, ppo: ppo.save(), league: saveLeague(live), rng: rng.state, worldCounter, round, cpu, ...(o.evalEvery > 0 ? { best } : {}) }));
  };
  const writeCkpts = (before: number): void => {
    for (const c of o.ckpt) {
      if (before < c && cpu >= c) {
        mkdirSync(o.ckptDir!, { recursive: true });
        writeFileAtomic(resolve(o.ckptDir!, `${c}.json`), JSON.stringify(serialiseLearner({ plan: start.plan, genome: ppo.theta })) + "\n");
        if (!o.quiet) console.log(`checkpoint ${c} s CPU at round ${round} (${cpu.toFixed(0)} s)`);
      }
    }
  };
  const logs: RoundLog[] = [];
  // The held-out check: returns the scores and whether they are the best so far (then written to --best).
  const check = async (): Promise<{ heldOut: Scores; best: boolean }> => {
    const l = { plan: start.plan, genome: Float32Array.from(ppo.theta) };
    const heldOut = await heldOutScore(l, o.evalSeeds, o.threads);
    const isBest = best === null || heldOut.survival > best;
    if (isBest) {
      best = heldOut.survival;
      if (o.best) writeFileAtomic(resolve(o.best), JSON.stringify(serialiseLearner(l)) + "\n");
    }
    return { heldOut, best: isBest };
  };
  if (o.evalEvery > 0 && round === 0) {
    const c0 = process.cpuUsage();
    const r = await check();
    const cb = process.cpuUsage(c0);
    cpu += (cb.user + cb.system) / 1e6 / o.threads;
    const line = { round: 0, updates: 0, ...r, cpu };
    if (o.log) appendFileSync(o.log, JSON.stringify(line) + "\n");
    if (!o.quiet) console.log(`held-out at the start: survival ${r.heldOut.survival.toFixed(3)}, food/min ${r.heldOut.foodPerMin.toFixed(1)}`);
  }
  let wallTotal = 0;
  let stopped: SelfPlayResult["stopped"] = "rounds";
  while (round < o.rounds) {
    if (o.chunk > 0 && wallTotal >= o.chunk) { stopped = "chunk"; break; }
    if (o.ckpt.length && cpu >= o.ckpt[o.ckpt.length - 1]!) { stopped = "ckpt"; break; }
    const t0 = performance.now();
    const c0 = process.cpuUsage();
    const policy: CrowdPolicy = { theta: Float32Array.from(ppo.theta), critic: Float32Array.from(ppo.save().critic), logStd: Float64Array.from(ppo.logStd), criticHidden: o.hidden };
    // Draw every world of the round first (the rng order does not depend on the play).
    const jobs: CrowdJob[] = [];
    const meta: { regime: Regime; names: string[]; seconds: number }[] = [];
    for (let i = 0; i < o.worlds; i++) {
      const seed = 1 + ((deriveSeed(o.seed, worldCounter++) >>> 0) % (HELD_BASE - 1));
      if (seed >= HELD_BASE) throw new Error("world seeds ran into the held-out range");
      const regime = o.regimes[Math.min(o.regimes.length - 1, Math.floor(rng.next() * o.regimes.length))]!;
      const w = draw(regime, seed);
      const crowd = o.crowd > 0 ? o.crowd : w.crowd;
      const d = { ...w, crowd, seconds: o.seconds > 0 ? o.seconds : w.seconds };
      const lw = drawWorld(live, () => rng.next());
      if (lw.kind !== "main") throw new Error("exploiter worlds are not trained yet");
      const { main, counts } = splitBodies(crowd - dummiesOf(d).length, lw.selfShare, lw.opponents); // hunt dummies are not league bodies
      const mainLearner = memberById(live, "main")!.learner!;
      const groups: GroupSpec[] = o.single
        ? [{ name: "main", count: 1, policy: 0, learner: mainLearner }, ...(main > 1 ? [{ name: "main", count: main - 1, policy: 0, learner: mainLearner }] : [])]
        : [{ name: "main", count: main, policy: 0, learner: mainLearner }];
      counts.forEach((n, i) => groups.push({ name: lw.opponents[i]!, count: n, policy: null, learner: memberById(live, lw.opponents[i]!)!.learner! }));
      placeGroups(d, groups.map((g) => g.count)); // fails early on a bad split
      jobs.push({ world: buildWorld(d, groups), task: { noiseSeed: deriveSeed(o.seed, 0x7a51, seed), policies: [policy], repeat: 3, gamma: o.gamma, lambda: o.lambda, everyTick: o.everyTick, ...(o.foodReward || o.killReward || o.energyShaping || o.energyReward || o.poisonCost !== SURVIVAL_REWARD.poisonCost ? { reward: { ...SURVIVAL_REWARD, poisonCost: o.poisonCost, food: o.foodReward, kill: o.killReward, energyPotential: (o.energyShaping * SURVIVAL_REWARD.perMinute) / (60 * STILL_UPKEEP), energyReward: (o.energyReward * SURVIVAL_REWARD.perMinute) / (60 * STILL_UPKEEP) } } : {}) } });
      meta.push({ regime, names: jobs[jobs.length - 1]!.world.groups.map((g) => g.name), seconds: d.seconds }); // the built world's groups, which end with the hunt dummies
    }
    const tp = performance.now();
    const results = await pool.play(jobs);
    const playSec = (performance.now() - tp) / 1000;
    const rollouts: BodyRollout[] = [];
    const lives: number[] = [], shares: number[] = [], learnLives: number[] = [], foods: number[] = [], poisons: number[] = [];
    let kills = 0;
    const regimes: Record<string, number> = {};
    const opponents: Record<string, number> = {};
    results.forEach((r, i) => {
      const m = meta[i]!;
      regimes[m.regime] = (regimes[m.regime] ?? 0) + 1;
      const kept = r.rollouts[0]!.filter((b) => !o.single || b.group === 0); // --single: only the first body learns
      rollouts.push(...kept);
      const rows: BodyRow[] = [];
      const learning = new Set(kept.map((b) => b.id));
      for (const b of r.outcomes) {
        const name = m.names[b.group]!;
        if (name === DUMMY) continue; // hunt dummies: no league row, no stats
        rows.push({ member: name, life: b.life });
        if (name === "main") {
          lives.push(b.life);
          shares.push(b.life / m.seconds);
          foods.push(b.food);
          poisons.push(b.poison);
          kills += b.kills;
          if (learning.has(b.id)) learnLives.push(b.life);
        } else opponents[name] = (opponents[name] ?? 0) + 1;
      }
      recordWorld(live, rows);
    });
    const lrScale = o.lrDecay > 0 ? o.lrEnd + (1 - o.lrEnd) * Math.max(0, 1 - live.mainUpdates / o.lrDecay) : 1;
    if (o.lrDecay > 0) ppo.setLrScale(lrScale);
    const tl = performance.now();
    const step = ppo.learn(rollouts);
    const learnSec = (performance.now() - tl) / 1000;
    const dg = ppo.lastDiag!;
    let thrust = 0, brake = 0, decisions = 0;
    for (const b of rollouts) for (let k = 1; k < b.z.length; k += 2) {
      const t = Math.tanh(b.z[k]!);
      thrust += t;
      if (t < -0.5) brake++;
      decisions++;
    }
    const ev = recordUpdates(live, "main", 1, { plan: start.plan, genome: Float32Array.from(ppo.theta) });
    const te = performance.now();
    const held = o.evalEvery > 0 && live.mainUpdates % o.evalEvery === 0 ? await check() : null;
    const evalSec = held ? (performance.now() - te) / 1000 : 0;
    round++;
    const cb = process.cpuUsage(c0);
    const before = cpu;
    cpu += (cb.user + cb.system) / 1e6 / o.threads;
    const wall = (performance.now() - t0) / 1000;
    wallTotal += wall;
    const log: RoundLog = {
      round, updates: live.mainUpdates, worlds: o.worlds, samples: rollouts.reduce((s, b) => s + b.logp.length, 0), bodies: rollouts.length,
      mainLife: mean(lives), mainLifeShare: mean(shares), learnLife: mean(learnLives), food: mean(foods), foodPerMin: foods.reduce((a, b) => a + b, 0) / (lives.reduce((a, b) => a + b, 0) / 60), thrust: thrust / decisions, brake: brake / decisions, poison: mean(poisons), killsPerMin: kills / (lives.reduce((a, b) => a + b, 0) / 60), poisonPerMin: poisons.reduce((a, b) => a + b, 0) / (lives.reduce((a, b) => a + b, 0) / 60), regimes, opponents,
      train: step.train, kl: ppo.lastKl, lr: o.lr * lrScale, logStd: dg.logStd, explainedVar: dg.explainedVar, clipFrac: dg.clipFrac, gradNorm: dg.gradNorm, saturated: dg.saturated,
      thetaNorm: Math.hypot(...dg.layerNorm), learnSec, playSec, evalSec, ...(held ? held : {}), forgetting: forgettingIndex(live).index, cycling: cyclingIndex(live).index, snapshot: ev.snapshot, cpu, wall,
    };
    logs.push(log);
    if (o.log) appendFileSync(o.log, JSON.stringify(log) + "\n");
    if (held && !o.quiet) console.log(`held-out after ${live.mainUpdates} updates: survival ${held.heldOut.survival.toFixed(3)}${held.best ? " (best)" : ""}`);
    if (!o.quiet && (round % 10 === 0 || round === 1)) console.log(`round ${round}: ${log.samples} samples, main life ${log.mainLife.toFixed(1)} s (${(100 * log.mainLifeShare).toFixed(0)}% of T), poison ${log.poison.toFixed(2)}, ${wall.toFixed(1)} s (${cpu.toFixed(0)} s CPU)`);
    writeCkpts(before);
    if (round % 25 === 0) save();
  }
  save();
  return { logs, rounds: round, cpu, learner: { plan: start.plan, genome: Float32Array.from(ppo.theta) }, league: live, worldCounter, stopped };
}

function main(): Promise<void> {
  const { values } = strictArgs({
    options: {
      from: { type: "string", default: DEFAULT_OPTIONS.from }, rounds: { type: "string", default: String(DEFAULT_OPTIONS.rounds) }, worlds: { type: "string", default: String(DEFAULT_OPTIONS.worlds) },
      seed: { type: "string", default: "1" }, regimes: { type: "string", default: REGIMES.join(",") }, founders: { type: "string", default: "all" }, evolved: { type: "string", default: "" },
      "evolved-per": { type: "string", default: "2" }, single: { type: "boolean", default: false }, crowd: { type: "string", default: "0" }, seconds: { type: "string", default: "0" },
      gamma: { type: "string", default: String(DEFAULT_OPTIONS.gamma) }, lambda: { type: "string", default: String(DEFAULT_OPTIONS.lambda) }, "sample-cap": { type: "string", default: String(DEFAULT_OPTIONS.sampleCap) },
      "return-norm": { type: "boolean", default: false }, "every-tick": { type: "string", default: "1" }, "food-reward": { type: "string", default: "0" }, "kill-reward": { type: "string", default: "0" }, "energy-shaping": { type: "string", default: "0" }, "energy-reward": { type: "string", default: "0" }, "poison-cost": { type: "string", default: String(SURVIVAL_REWARD.poisonCost) }, epochs: { type: "string", default: "2" }, minibatch: { type: "string", default: "256" }, lr: { type: "string", default: String(DEFAULT_OPTIONS.lr) },
      "critic-lr": { type: "string", default: String(DEFAULT_OPTIONS.criticLr) }, hidden: { type: "string", default: "32" }, entropy: { type: "string", default: "0" },
      "lr-decay": { type: "string", default: "0" }, "lr-end": { type: "string", default: "1" }, anchor: { type: "string", default: "0" }, "eval-every": { type: "string", default: "0" }, "eval-seeds": { type: "string", default: "16" }, best: { type: "string" },
      "snapshot-every": { type: "string", default: "250" }, threads: { type: "string", default: "1" }, state: { type: "string" }, ckpt: { type: "string" }, "ckpt-dir": { type: "string" },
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
    epochs: positiveInt("epochs", values.epochs), minibatch: positiveInt("minibatch", values.minibatch), lr: finiteNumber("lr", values.lr, Number.MIN_VALUE), criticLr: finiteNumber("critic-lr", values["critic-lr"], Number.MIN_VALUE),
    hidden: positiveInt("hidden", values.hidden), entropy: finiteNumber("entropy", values.entropy, 0),
    lrDecay: positiveInt("lr-decay", values["lr-decay"], 0), lrEnd: finiteNumber("lr-end", values["lr-end"], Number.MIN_VALUE, 1), anchor: finiteNumber("anchor", values.anchor, 0),
    evalEvery: positiveInt("eval-every", values["eval-every"], 0), evalSeeds: positiveInt("eval-seeds", values["eval-seeds"]), best: values.best, snapshotEvery: positiveInt("snapshot-every", values["snapshot-every"]),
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
