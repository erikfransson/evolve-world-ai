import type { PoolEntry } from "../sim/seedPool.ts";
import { SELF, runEpisode } from "../sim/rl/env.ts";
import type { EnvSpec, Learner, Library } from "../sim/rl/env.ts";
import { startRollout } from "../sim/rl/rollout.ts";
import type { Rollout, RolloutTask } from "../sim/rl/rollout.ts";
import { recordEpisode, recordingBuffers } from "../sim/rl/recording.ts";
import type { Recording } from "../sim/rl/recording.ts";
import type { RlTask } from "../sim/rl/trainer.ts";
import { JobPool, inlinePort, jobHelper } from "./jobPool.ts";
import type { CriticMessage, JobPort, Posted, Reply } from "./jobPool.ts";

export type { RlTask } from "../sim/rl/trainer.ts";

// Episodes of the RL trainer spread over helper threads. A reward is a pure function of genome, env and seed,
// so results come back by task index and do not depend on the thread count.

// Sent once to each helper: everything an episode needs besides its genome.
export interface RlSetup {
  envs: EnvSpec[];
  plan: Learner["plan"];
  pool: PoolEntry[] | null;
  library: Library;
}

type RlMessage =
  | ({ type: "setup" } & RlSetup)
  | { type: "league"; genomes: Float32Array[] }; // the self-play rivals from now on (see SELF)
type RlWork =
  | ({ type: "rollout" } & RolloutTask) // a stochastic episode of backprop RL, played against a mirror of the learner
  | { type: "batch"; genomes: Float32Array[]; tasks: Float64Array } // episodes in a row: triples (env, index into genomes, seed)
  | ({ type: "record"; every: number; inputs: boolean } & RlTask); // inputs: also record the brain input
type RlResult = { rewards: Float64Array } | { recording: Recording } | { rollout: Rollout };

export type RlJob = RlMessage | CriticMessage | Posted<RlWork>;
export type RlDone = Reply<RlResult>;
export type RlPort = JobPort<RlWork, RlMessage, RlResult>;

// Body of a helper, shared by the browser and Node entries and the in-process port: a setup has no reply.
export function rlHelper(): (job: RlJob) => RlDone[] {
  let setup: RlSetup;
  let base: Library; // without the league, which rollouts do not use
  const answer = jobHelper<RlWork, RlResult>((job) => {
    if (job.type === "batch") {
      const rewards = new Float64Array(job.tasks.length / 3);
      const learners = job.genomes.map((genome) => ({ plan: setup.plan, genome }));
      for (let k = 0; k < rewards.length; k++) {
        const env = setup.envs[job.tasks[3 * k]!]!;
        rewards[k] = runEpisode(env, learners[job.tasks[3 * k + 1]!]!, job.tasks[3 * k + 2]!, setup.pool, setup.library).reward;
      }
      return { rewards };
    }
    const env = setup.envs[job.env]!;
    if (job.type === "record") return { recording: recordEpisode(env, { plan: setup.plan, genome: job.genome }, job.seed, setup.pool, setup.library, job.every, job.inputs) };
    const finish = startRollout(env, setup.plan, job, setup.pool, base);
    return job.critic ? { rollout: finish(job.critic) } : (critic) => ({ rollout: finish(critic) });
  });
  return (job) => {
    if (job.type === "setup") {
      setup = job;
      base = job.library;
      return [];
    }
    if (job.type === "league") {
      const league = job.genomes.map((genome) => ({ plan: setup.plan, genome }));
      setup = { ...setup, library: Object.assign(Object.create(null) as Library, setup.library, { [SELF]: league }) };
      return [];
    }
    return [answer(job)];
  };
}

// The buffers of a reply to hand over instead of copy.
export const rlTransferList = (done: RlDone): ArrayBuffer[] => {
  if ("recording" in done) return recordingBuffers(done.recording);
  if ("rollout" in done) {
    const r = done.rollout;
    return [r.obs.buffer, r.z.buffer, r.logp.buffer, r.adv.buffer, r.ret.buffer] as ArrayBuffer[];
  }
  return [];
};

export const inlineRlPort = (): RlPort => inlinePort(rlHelper());

const STALL_MS = 120_000; // nothing played for this long fails the run: an episode takes well under a second
const MAX_BATCH = 16; // episodes per batch at most, so one batch stays far inside STALL_MS even with few helpers

// Batch sizes for `total` episodes: half an even share of what is left, so they shrink towards the end and the helpers finish together.
export function batchSizes(total: number, helpers: number): number[] {
  const sizes: number[] = [];
  for (let left = total; left > 0; left -= sizes[sizes.length - 1]!) sizes.push(Math.min(MAX_BATCH, Math.ceil(left / (2 * helpers))));
  return sizes;
}

// The envs, seed pool and library stay on the helpers. By default a browser that cannot start nested workers plays on the caller's thread (see JobPool).
export class RlPool {
  private readonly pool: JobPool<RlWork, RlMessage, RlResult>;
  private setup: RlSetup;
  private league: Float32Array[] | null = null;

  constructor(ports: RlPort[], setup: RlSetup, fallback: () => RlPort = inlineRlPort) {
    this.setup = setup;
    this.pool = new JobPool(ports, { inFlight: 2, stallMs: STALL_MS, hello: () => this.hello(), fallback });
  }

  private hello(): RlMessage[] {
    return [{ type: "setup", ...this.setup }, ...(this.league ? [{ type: "league" as const, genomes: this.league }] : [])];
  }

  // Rewards of the tasks, in task order. background: played on helpers the other calls leave idle.
  async rewards(tasks: readonly RlTask[], background = false): Promise<number[]> {
    // Batches of consecutive tasks (genome by genome), so a genome crosses to a helper once per batch.
    const jobs: RlWork[] = [];
    let from = 0;
    for (const size of batchSizes(tasks.length, this.pool.helpers)) {
      const end = from + size;
      const index = new Map<Float32Array, number>();
      const genomes: Float32Array[] = [];
      const triples = new Float64Array(3 * (end - from));
      for (let k = from; k < end; k++) {
        const t = tasks[k]!;
        let gi = index.get(t.genome);
        if (gi === undefined) index.set(t.genome, (gi = genomes.push(t.genome) - 1));
        triples.set([t.env, gi, t.seed], 3 * (k - from));
      }
      jobs.push({ type: "batch", genomes, tasks: triples });
      from = end;
    }
    const done = await this.pool.run({ jobs, what: "episode", background });
    return done.flatMap((d) => Array.from((d as { rewards: Float64Array }).rewards));
  }

  // Backprop RL's stochastic episodes, in task order. lateCritic stands in for the tasks' null critics: the episodes play while it is pending.
  async rollouts(tasks: readonly RolloutTask[], lateCritic?: Promise<Float32Array>): Promise<Rollout[]> {
    const done = await this.pool.run({ jobs: tasks.map((t) => ({ type: "rollout" as const, ...t })), what: "episode", lateCritic });
    return done.map((d) => (d as { rollout: Rollout }).rollout);
  }

  // The tasks played and recorded (see recordEpisode), in task order; withInputs says which also keep the brain input.
  async recordings(tasks: readonly RlTask[], every: number, withInputs: (k: number) => boolean): Promise<Recording[]> {
    const done = await this.pool.run({ jobs: tasks.map((t, k) => ({ type: "record" as const, every, inputs: withInputs(k), ...t })), what: "episode" });
    return done.map((d) => (d as { recording: Recording }).recording);
  }

  // Other envs for the episodes that follow: the helpers keep running and get the new setup (and the league again).
  setEnvs(envs: EnvSpec[]): void {
    this.resetup({ envs });
  }

  // Another brain plan for the episodes that follow (a pool that scores learners of different designs).
  setPlan(plan: RlSetup["plan"]): void {
    this.resetup({ plan });
  }

  private resetup(change: Partial<RlSetup>): void {
    this.setup = { ...this.setup, ...change };
    for (const msg of this.hello()) this.pool.tell(msg);
  }

  // Self-play rivals for the episodes the helpers are handed from here on, so a call still running must have the same ones.
  setLeague(genomes: readonly Float32Array[]): void {
    this.league = genomes.map((g) => Float32Array.from(g));
    this.pool.tell({ type: "league", genomes: this.league });
  }

  close(): void {
    this.pool.close();
  }
}
