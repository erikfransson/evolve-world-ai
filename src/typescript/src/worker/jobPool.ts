import type { Port } from "./port.ts";

// Jobs spread over helper threads, for RlPool and LeaguePool. A result is a pure function of its job, so results come back in job order and do not
// depend on the thread count. A rollout needs the critic only for the values at its end, so it plays while the critic still trains (Critic.setRunner):
// a helper plays a job without a critic, replies `played` so the pool hands it the next one, and replies the result once the weights are in.

export type Posted<Job> = Job & { id: number; late?: Float32Array }; // late: the weights the job was made without, when they came in before it was handed out
export interface CriticMessage {
  type: "critic";
  id: number; // a played job
  weights: Float32Array;
}
export type Reply<R> = (R & { id: number }) | { id: number; played: true } | { id: number; error: string }; // error: the job threw
export type JobPort<Job, Msg, R> = Port<Msg | CriticMessage | Posted<Job>, Reply<R>>;

const isCritic = (msg: object): msg is CriticMessage => "weights" in msg;

// The answers of a helper. play returns a job's result, or for a job without a critic the function that makes it from the weights.
export function jobHelper<Job extends object, R extends object>(play: (job: Job) => R | ((critic: Float32Array) => R)): (msg: Posted<Job> | CriticMessage) => Reply<R> {
  const waiting = new Map<number, (critic: Float32Array) => R>();
  return (msg) => {
    const { id } = msg;
    try {
      if (isCritic(msg)) {
        const finish = waiting.get(id)!;
        waiting.delete(id);
        return { ...finish(msg.weights), id };
      }
      const done = play(msg);
      if (typeof done !== "function") return { ...(done as R), id };
      const finish = done as (critic: Float32Array) => R;
      if (msg.late) return { ...finish(msg.late), id };
      waiting.set(id, finish);
      return { id, played: true };
    } catch (error) {
      return { id, error: error instanceof Error ? error.message : String(error) };
    }
  };
}

// A helper that runs on the caller's thread, for one thread and for tests.
export function inlinePort<In, Out>(helper: (msg: In) => Out[]): Port<In, Out> {
  let callback: (out: Out) => void = () => {};
  return {
    post: (msg) => {
      for (const out of helper(msg)) queueMicrotask(() => callback(out));
    },
    onMessage: (cb) => { callback = cb; },
    onError: () => {},
    terminate: () => {},
  };
}

export interface JobCall<Job, Msg> {
  jobs: readonly Job[]; // in the order they are handed out
  what: string; // one job, for the error texts
  before?: () => { msg: Msg; transfer: ArrayBuffer[] }; // goes to each helper ahead of the jobs; made per helper, since buffers are handed over
  lateCritic?: Promise<Float32Array>; // the critic of the jobs made without one; they play while it is pending
  background?: boolean; // played on helpers the other calls leave idle
}

interface Run<Job, Msg, R> extends JobCall<Job, Msg> {
  first: number; // the id of job 0; ids run on over the calls
  critic: Float32Array | null; // lateCritic's weights once they are in
  results: R[];
  next: number; // first job not yet handed out
  remaining: number;
  resolve: (results: R[]) => void;
  reject: (error: unknown) => void;
}

export interface JobPoolOptions<Job, Msg, R> {
  inFlight: number; // jobs queued per helper: with 2 it never waits for the next one. Near the end only one, so no job waits behind another while a helper idles
  stallMs: number; // no job played or finished for this long breaks the pool
  hello: () => Msg[]; // what a new helper needs first
  fallback: (() => JobPort<Job, Msg, R>) | null;
}

// Hands jobs one by one to the helpers with room and gathers the results. Several calls may run at once: the ones in front go first and background ones last.
// A failure before the first reply switches to `fallback` (the browser could not start nested workers); a later one, or close(), breaks the pool for good.
export class JobPool<Job extends object, Msg extends object, R extends object> {
  private ports: JobPort<Job, Msg, R>[];
  private readonly o: JobPoolOptions<Job, Msg, R>;
  private load = new Map<JobPort<Job, Msg, R>, number>(); // jobs in flight per port
  private waiting = new Map<number, JobPort<Job, Msg, R>>(); // jobs played that wait for the critic, and where
  private runs: Run<Job, Msg, R>[] = []; // in the order they are served
  private nextId = 0;
  private broken: { error: unknown } | null = null;
  private started = false;
  private watchdog: ReturnType<typeof setTimeout> | null = null;

  constructor(ports: JobPort<Job, Msg, R>[], o: JobPoolOptions<Job, Msg, R>) {
    this.ports = ports;
    this.o = o;
    this.attach();
  }

  get helpers(): number {
    return this.ports.length;
  }

  // To every helper, ahead of the jobs not yet handed out. o.hello has to repeat it for a fallback.
  tell(msg: Msg): void {
    if (!this.broken) for (const port of this.ports) port.post(msg);
  }

  run(call: JobCall<Job, Msg>): Promise<R[]> {
    if (this.broken) return Promise.reject(this.broken.error);
    const n = call.jobs.length;
    if (n === 0) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
      const run: Run<Job, Msg, R> = { ...call, first: this.nextId, critic: null, results: new Array(n), next: 0, remaining: n, resolve, reject };
      this.nextId += n;
      const at = call.background ? -1 : this.runs.findIndex((r) => r.background);
      this.runs.splice(at < 0 ? this.runs.length : at, 0, run);
      call.lateCritic?.then((weights) => {
        run.critic = weights;
        for (const [id, port] of this.waiting) if (this.runOf(id) === run) port.post({ type: "critic", id, weights });
      }).catch((error: unknown) => this.fail(error));
      this.arm();
      try {
        this.prepare(run);
        this.dispatch();
      } catch (error) {
        this.fail(error); // a post that throws (DataCloneError)
      }
    });
  }

  close(): void {
    this.fail(new Error("pool closed"));
  }

  private attach(): void {
    for (const port of this.ports) {
      this.load.set(port, 0);
      port.onMessage((reply) => this.handleReply(port, reply));
      port.onError((error) => this.handleError(port, error));
      for (const msg of this.o.hello()) port.post(msg);
    }
  }

  private prepare(run: Run<Job, Msg, R>): void {
    if (!run.before) return;
    for (const port of this.ports) {
      const { msg, transfer } = run.before();
      port.post(msg, transfer);
    }
  }

  private runOf(id: number): Run<Job, Msg, R> | undefined {
    return this.runs.find((r) => id >= r.first && id < r.first + r.jobs.length);
  }

  private dispatch(): void {
    let left = this.runs.reduce((n, r) => n + r.jobs.length - r.next, 0);
    for (let queued = 1; queued <= this.o.inFlight; queued++) {
      for (const port of this.ports) {
        if (left === 0 || (queued > 1 && left <= this.ports.length)) return;
        if (this.load.get(port)! >= queued) continue;
        const run = this.runs.find((r) => r.next < r.jobs.length)!;
        const index = run.next++;
        left--;
        this.load.set(port, this.load.get(port)! + 1);
        port.post({ ...run.jobs[index]!, id: run.first + index, ...(run.critic ? { late: run.critic } : {}) });
      }
    }
  }

  private handleReply(port: JobPort<Job, Msg, R>, reply: Reply<R>): void {
    const { id } = reply;
    const run = this.runOf(id);
    if (!run || run.results[id - run.first] || !this.ports.includes(port)) return; // answered already, or a late reply of a replaced port
    this.started = true;
    if ("error" in reply) return this.fail(new Error(`${run.what} failed: ${reply.error}`));
    if (!this.waiting.delete(id)) this.load.set(port, this.load.get(port)! - 1); // a job that waited gave its place back when it was played
    if ("played" in reply) {
      if (!run.lateCritic) return this.fail(new Error(`${run.what} without a critic`));
      this.waiting.set(id, port);
      if (run.critic) port.post({ type: "critic", id, weights: run.critic });
    } else {
      run.results[id - run.first] = reply;
      if (--run.remaining === 0) {
        this.runs.splice(this.runs.indexOf(run), 1);
        run.resolve(run.results);
      }
    }
    if (this.runs.length) this.arm();
    else this.disarm();
    this.dispatch();
  }

  private handleError(port: JobPort<Job, Msg, R>, error: unknown): void {
    if (!this.ports.includes(port)) return; // a port already replaced
    if (this.started || this.broken || !this.o.fallback) return this.fail(error);
    console.warn("Helper threads failed to start, running serially:", error);
    for (const p of this.ports) p.terminate();
    this.started = true; // one fallback only
    this.ports = [this.o.fallback()];
    this.load.clear();
    this.attach();
    for (const run of this.runs) {
      this.prepare(run);
      run.next = 0; // nothing had finished, so every job goes again
    }
    this.dispatch();
  }

  // (Re)starts the no-progress timer of the running jobs.
  private arm(): void {
    this.disarm();
    this.watchdog = setTimeout(() => this.fail(new Error(`no ${this.runs[0]!.what} finished for ${this.o.stallMs / 1000} s, the helper threads seem stuck`)), this.o.stallMs);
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
    const runs = this.runs;
    this.runs = [];
    for (const run of runs) run.reject(error);
  }
}
