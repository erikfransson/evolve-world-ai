import { startCrowd } from "../sim/rl/crowdRollout.ts";
import type { BodyRollout, CrowdJob, CrowdPolicy, CrowdResult, CrowdTask, CrowdWorld } from "../sim/rl/crowdRollout.ts";
import type { CastMember } from "../sim/ecosystem.ts";
import type { PoolEntry } from "../sim/seedPool.ts";
import type { Library } from "../sim/rl/env.ts";
import type { HeldEpisode, MetricRow } from "../sim/rl/heldScore.ts";
import { transferEpisode } from "../sim/rl/transfer.ts";
import { JobPool, inlinePort, jobHelper } from "./jobPool.ts";
import type { CriticMessage, JobPort, Posted, Reply } from "./jobPool.ts";

// Crowd worlds (T11 WP5) spread over helper threads. A world's result is a pure function of its job, so results come back in job order
// and do not depend on the thread count. Genomes (cast genomes, policy weights) cross once per round as a table of typed arrays,
// and each job names its genomes by index; the caller's arrays stay intact (each helper gets a copy).
// Between rounds the same helpers play the held-out check's episodes.

type WireMember = Omit<CastMember, "genome">;
interface WirePolicy {
  theta: number; // index into the genome table
  critic: number; // -1: comes later (JobCall.lateCritic)
  logStd: Float64Array;
  criticHidden: number;
}
// What the check's episodes need besides the learner.
export interface EpisodeAssets {
  pool: PoolEntry[] | null;
  library: Library;
}
type LeagueMessage =
  | ({ type: "assets" } & EpisodeAssets)
  | { type: "round"; genomes: Float32Array[] }; // the genome table of the worlds that follow
type LeagueWork =
  | ({ type: "episode" } & HeldEpisode)
  | { type: "play"; world: Omit<CrowdWorld, "cast">; cast: WireMember[]; castGenome: Int32Array; task: Omit<CrowdTask, "policies">; policies: WirePolicy[] };
type LeagueResult = { result: CrowdResult } | { row: MetricRow };

export type LeagueIn = LeagueMessage | CriticMessage | Posted<LeagueWork>;
export type LeagueOut = Reply<LeagueResult>;
export type LeaguePort = JobPort<LeagueWork, LeagueMessage, LeagueResult>;

// Body of a helper, shared by the browser and Node entries and the in-process port: its replies to a message.
export function leagueHelper(): (msg: LeagueIn) => LeagueOut[] {
  let table: Float32Array[] = [];
  let assets: EpisodeAssets = { pool: null, library: {} };
  const at = (i: number): Float32Array => {
    const g = table[i];
    if (!g) throw new Error("genome index out of range");
    return g;
  };
  const answer = jobHelper<LeagueWork, LeagueResult>((job) => {
    if (job.type === "episode") return { row: transferEpisode(job.env, job.learner, job.seed, assets.pool, assets.library) };
    const world: CrowdWorld = { ...job.world, cast: job.cast.map((m, k) => ({ ...m, genome: at(job.castGenome[k]!) })) };
    const task: CrowdTask = { ...job.task, policies: job.policies.map((p) => ({ theta: at(p.theta), critic: p.critic < 0 ? null : at(p.critic), logStd: p.logStd, criticHidden: p.criticHidden })) };
    const finish = startCrowd(world, task);
    return task.policies.every((p) => p.critic) ? { result: finish(null) } : (critic) => ({ result: finish(critic) });
  });
  return (msg) => {
    if (msg.type === "assets") assets = msg;
    else if (msg.type === "round") table = msg.genomes;
    else return [answer(msg)];
    return [];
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

export const inlineLeaguePort = (): LeaguePort => inlinePort(leagueHelper());

const STALL_MS = 600_000; // no world played for this long fails the pool

// One world or episode per helper at a time. One call at a time.
export class LeaguePool {
  private readonly pool: JobPool<LeagueWork, LeagueMessage, LeagueResult>;
  private assets: EpisodeAssets | null = null;
  private running = false; // the helpers hold one round's genome table

  constructor(ports: LeaguePort[], fallback: (() => LeaguePort) | null = null) {
    this.pool = new JobPool(ports, { inFlight: 1, stallMs: STALL_MS, hello: () => (this.assets ? [{ type: "assets", ...this.assets }] : []), fallback });
  }

  // For the episodes that follow; without them no seed pool and an empty library.
  setAssets(assets: EpisodeAssets): void {
    this.assets = assets;
    this.pool.tell({ type: "assets", ...assets });
  }

  // Plays the worlds and returns their results in job order. The genomes are read when play() is called, so the caller may change its
  // policies at once. lateCritic stands in for the policies' null critics: the worlds play while it is pending.
  async play(jobs: readonly CrowdJob[], lateCritic?: Promise<Float32Array>): Promise<CrowdResult[]> {
    const index = new Map<Float32Array, number>();
    const genomes: Float32Array[] = [];
    const ix = (g: Float32Array): number => {
      let i = index.get(g);
      if (i === undefined) index.set(g, (i = genomes.push(g) - 1));
      return i;
    };
    const work = jobs.map(({ world, task }): LeagueWork => {
      const { cast, ...rest } = world;
      const { policies, ...taskRest } = task;
      return {
        type: "play", world: rest, task: taskRest,
        cast: cast.map(({ genome: _genome, ...m }) => m),
        castGenome: Int32Array.from(cast, (m) => ix(m.genome as Float32Array)),
        policies: policies.map((p: CrowdPolicy) => ({ theta: ix(p.theta), critic: p.critic ? ix(p.critic) : -1, logStd: p.logStd, criticHidden: p.criticHidden })),
      };
    });
    // The longest first (by body-seconds), so no long one starts last and runs alone.
    const cost = jobs.map(({ world }) => world.seconds * world.cast.length);
    const order = jobs.map((_, i) => i).sort((a, b) => cost[b]! - cost[a]!);
    const before = (): { msg: LeagueMessage; transfer: ArrayBuffer[] } => {
      const copies = genomes.map((g) => g.slice());
      return { msg: { type: "round", genomes: copies }, transfer: copies.map((g) => g.buffer as ArrayBuffer) };
    };
    const done = await this.alone(() => this.pool.run({ jobs: order.map((i) => work[i]!), what: "crowd world", before, lateCritic }));
    const results = new Array<CrowdResult>(jobs.length);
    done.forEach((d, k) => (results[order[k]!] = (d as { result: CrowdResult }).result));
    return results;
  }

  // Plays held-out episodes and returns their metrics in order.
  async episodes(list: readonly HeldEpisode[]): Promise<MetricRow[]> {
    const done = await this.alone(() => this.pool.run({ jobs: list.map((e) => ({ type: "episode" as const, ...e })), what: "held-out episode" }));
    return done.map((d) => (d as { row: MetricRow }).row);
  }

  private async alone<T>(call: () => Promise<T>): Promise<T> {
    if (this.running) throw new Error("pool already running");
    this.running = true;
    try {
      return await call();
    } finally {
      this.running = false;
    }
  }

  // Terminates the helpers; a call in flight rejects.
  close(): void {
    this.pool.close();
  }
}
