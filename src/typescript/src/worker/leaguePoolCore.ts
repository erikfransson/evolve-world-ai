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
// With a fallback, a helper failure before the first result switches to it (the browser could not load nested workers), as RlPool does.
export class LeaguePoolImpl implements LeaguePool {
  private busy = new Set<LeaguePort>();
  private run: Run | null = null;
  private broken: { error: unknown } | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private genomes: Float32Array[] = []; // the running round's genome table, sent again to a fallback port

  private ports: LeaguePort[];
  private readonly fallback: (() => LeaguePort) | null;

  constructor(ports: LeaguePort[], fallback: (() => LeaguePort) | null = null) {
    this.ports = ports;
    this.fallback = fallback;
    this.attach(ports);
  }

  private attach(ports: LeaguePort[]): void {
    for (const port of ports) {
      port.onMessage((out) => this.handleDone(port, out));
      port.onError((error) => this.handleError(port, error));
    }
  }

  private sendRound(port: LeaguePort): void {
    const copies = this.genomes.map((g) => g.slice()); // a copy per helper, handed over
    port.post({ type: "round", genomes: copies }, copies.map((g) => g.buffer as ArrayBuffer));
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
      this.genomes = genomes;
      for (const port of this.ports) this.sendRound(port);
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
    if (!r || r.done[out.id] || !this.ports.includes(port)) return;
    if ("error" in out) return this.fail(new Error(`crowd world failed: ${out.error}`));
    this.started = true;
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

  private handleError(port: LeaguePort, error: unknown): void {
    if (!this.ports.includes(port)) return; // a port already replaced
    if (this.started || this.broken || !this.fallback) return this.fail(error);
    console.warn("League helpers failed to start, playing serially:", error);
    for (const p of this.ports) p.terminate();
    this.started = true; // one fallback only
    this.ports = [this.fallback()];
    this.busy.clear();
    this.attach(this.ports);
    const r = this.run;
    if (!r) return;
    this.sendRound(this.ports[0]!);
    r.next = 0; // nothing had finished, so every world goes again
    this.dispatch();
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
