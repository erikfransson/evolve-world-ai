import { Worker } from "node:worker_threads";
import { playCrowd } from "../sim/rl/crowdRollout.ts";
import type { BodyRollout, CrowdPolicy, CrowdResult, CrowdTask, CrowdWorld } from "../sim/rl/crowdRollout.ts";
import type { CastMember } from "../sim/ecosystem.ts";
import type { Port } from "./port.ts";

// Crowd worlds (T11 WP5) spread over helper threads. A world's result is a pure function of its job, so results come back in job order
// and do not depend on the thread count. Genomes (cast genomes, policy weights) cross once per round as a table of typed arrays,
// and each job names its genomes by index; the caller's arrays stay intact (each helper gets a copy).

export interface CrowdJob {
  world: CrowdWorld;
  task: CrowdTask;
}

type WireMember = Omit<CastMember, "genome">;
interface WirePolicy {
  theta: number; // index into the genome table
  critic: number;
  logStd: Float64Array;
  criticHidden: number;
}
export type LeagueIn =
  | { type: "round"; genomes: Float32Array[] } // the genome table of the jobs that follow
  | { type: "play"; id: number; world: Omit<CrowdWorld, "cast">; cast: WireMember[]; castGenome: Int32Array; task: Omit<CrowdTask, "policies">; policies: WirePolicy[] };
export type LeagueOut = { id: number; result: CrowdResult } | { id: number; error: string };
export type LeaguePort = Port<LeagueIn, LeagueOut>;

// Body of a helper, shared by the Node entry and the in-process port.
export function leagueHelper(): (msg: LeagueIn) => LeagueOut | null {
  let table: Float32Array[] = [];
  return (msg) => {
    if (msg.type === "round") {
      table = msg.genomes;
      return null;
    }
    try {
      const at = (i: number): Float32Array => {
        const g = table[i];
        if (!g) throw new Error("genome index out of range");
        return g;
      };
      const world: CrowdWorld = { ...msg.world, cast: msg.cast.map((m, k) => ({ ...m, genome: at(msg.castGenome[k]!) })) };
      const task: CrowdTask = { ...msg.task, policies: msg.policies.map((p) => ({ theta: at(p.theta), critic: at(p.critic), logStd: p.logStd, criticHidden: p.criticHidden })) };
      return { id: msg.id, result: playCrowd(world, task) };
    } catch (error) {
      return { id: msg.id, error: error instanceof Error ? error.message : String(error) };
    }
  };
}

// The buffers of a reply to hand over instead of copy (each once).
export function leagueTransferList(out: LeagueOut): ArrayBuffer[] {
  if (!("result" in out)) return [];
  const seen = new Set<ArrayBuffer>();
  for (const group of out.result.rollouts) {
    for (const r of group as BodyRollout[]) for (const a of [r.obs, r.z, r.logp, r.adv, r.ret, r.rewards]) seen.add(a.buffer as ArrayBuffer);
  }
  return [...seen];
}

// A helper on the caller's thread, for one thread and for tests.
export function inlineLeaguePort(): LeaguePort {
  const helper = leagueHelper();
  let callback: (out: LeagueOut) => void = () => {};
  return {
    post: (msg) => {
      const out = helper(msg);
      if (out) queueMicrotask(() => callback(out));
    },
    onMessage: (cb) => { callback = cb; },
    onError: () => {},
    terminate: () => {},
  };
}

const STALL_MS = 600_000; // no world finished for this long fails the pool

interface Run {
  jobs: LeagueIn[];
  results: CrowdResult[];
  done: boolean[];
  next: number;
  remaining: number;
  resolve: (results: CrowdResult[]) => void;
  reject: (error: unknown) => void;
}

export interface LeaguePool {
  // Plays the jobs and returns their results in job order. The genomes are read when play() is called, so the caller may change its
  // policies at once; to overlap a round with Ppo.learn, call play() for the next round before learning on the previous results
  // (that round then plays the weights from before the update, one update stale). One play() at a time.
  play(jobs: readonly CrowdJob[]): Promise<CrowdResult[]>;
  close(): void; // terminates the helpers; a play() in flight rejects
}

// One world per helper at a time, handed out as helpers free up (worlds differ in length when learners die early).
export class LeaguePoolImpl implements LeaguePool {
  private busy = new Set<LeaguePort>();
  private run: Run | null = null;
  private broken: { error: unknown } | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;

  private readonly ports: LeaguePort[];

  constructor(ports: LeaguePort[]) {
    this.ports = ports;
    for (const port of ports) {
      port.onMessage((out) => this.handleDone(port, out));
      port.onError((error) => this.fail(error));
    }
  }

  play(jobs: readonly CrowdJob[]): Promise<CrowdResult[]> {
    if (this.broken) return Promise.reject(this.broken.error);
    if (this.run) return Promise.reject(new Error("pool already running"));
    if (!jobs.length) return Promise.resolve([]);
    let promise: Promise<CrowdResult[]> | null = null;
    try {
      const index = new Map<Float32Array, number>();
      const genomes: Float32Array[] = [];
      const ix = (g: Float32Array): number => {
        let i = index.get(g);
        if (i === undefined) index.set(g, (i = genomes.push(g) - 1));
        return i;
      };
      const msgs: LeagueIn[] = jobs.map(({ world, task }, id) => {
        const { cast, ...rest } = world;
        const { policies, ...taskRest } = task;
        return {
          type: "play", id, world: rest, task: taskRest,
          cast: cast.map(({ genome: _genome, ...m }) => m),
          castGenome: Int32Array.from(cast, (m) => ix(m.genome as Float32Array)),
          policies: policies.map((p: CrowdPolicy) => ({ theta: ix(p.theta), critic: ix(p.critic), logStd: p.logStd, criticHidden: p.criticHidden })),
        };
      });
      promise = new Promise<CrowdResult[]>((resolve, reject) => {
        this.run = { jobs: msgs, results: new Array(jobs.length), done: new Array(jobs.length).fill(false), next: 0, remaining: jobs.length, resolve, reject };
      });
      this.arm();
      for (const port of this.ports) {
        const copies = genomes.map((g) => g.slice()); // a copy per helper, handed over
        port.post({ type: "round", genomes: copies }, copies.map((g) => g.buffer as ArrayBuffer));
      }
      this.dispatch();
      return promise;
    } catch (error) {
      this.fail(error); // a post that throws (DataCloneError) breaks the pool and terminates the helpers
      return promise ?? Promise.reject(error); // the run's own promise, already rejected by fail()
    }
  }

  close(): void {
    this.fail(new Error("pool closed"));
  }

  private dispatch(): void {
    const r = this.run;
    if (!r) return;
    for (const port of this.ports) {
      if (r.next >= r.jobs.length) return;
      if (this.busy.has(port)) continue;
      this.busy.add(port);
      port.post(r.jobs[r.next++]!);
    }
  }

  private handleDone(port: LeaguePort, out: LeagueOut): void {
    const r = this.run;
    if (!r || r.done[out.id]) return;
    if ("error" in out) return this.fail(new Error(`crowd world failed: ${out.error}`));
    this.busy.delete(port);
    r.results[out.id] = out.result;
    r.done[out.id] = true;
    if (--r.remaining === 0) {
      this.disarm();
      this.run = null;
      r.resolve(r.results);
    } else {
      this.arm();
      this.dispatch();
    }
  }

  private arm(): void {
    this.disarm();
    this.watchdog = setTimeout(() => this.fail(new Error(`no crowd world finished for ${STALL_MS / 1000} s, the helper threads seem stuck`)), STALL_MS);
  }

  private disarm(): void {
    if (this.watchdog !== null) clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  private fail(error: unknown): void {
    this.disarm();
    if (this.broken) return;
    this.broken = { error };
    for (const port of this.ports) port.terminate();
    const r = this.run;
    this.run = null;
    r?.reject(error);
  }
}

// Pool over helper worker_threads, or the caller's own thread for one. Call close() so the process can exit.
export function createLeaguePool(threads: number): LeaguePool {
  if (!Number.isInteger(threads) || threads < 1) throw new Error("threads must be a positive integer");
  if (threads === 1) return new LeaguePoolImpl([inlineLeaguePort()]);
  return new LeaguePoolImpl(workerPorts(threads, () => new Worker(new URL("./leagueHelperNode.ts", import.meta.url))));
}

// Ports over n new workers; if one fails to start, the ones already running are terminated.
export function workerPorts(n: number, spawn: () => Worker): LeaguePort[] {
  const workers: Worker[] = [];
  try {
    for (let i = 0; i < n; i++) workers.push(spawn());
  } catch (error) {
    for (const w of workers) void w.terminate();
    throw error;
  }
  return workers.map((worker) => ({
    post: (msg, transfer) => worker.postMessage(msg, (transfer ?? []) as ArrayBuffer[]),
    onMessage: (callback) => { worker.on("message", callback); },
    onError: (callback) => {
      worker.on("error", callback);
      worker.on("exit", (code) => callback(new Error(`league helper exited with code ${code}`)));
    },
    terminate: () => { void worker.terminate(); },
  }));
}
