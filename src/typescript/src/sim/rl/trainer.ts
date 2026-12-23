import { createRng, deriveSeed } from "../rng.ts";
import type { StatefulRng } from "../rng.ts";
import type { EnvSpec } from "./env.ts";
import { Es } from "./es.ts";
import { assertFinite } from "./resume.ts";
import type { Rollout, RolloutTask } from "./rollout.ts";
import type { EsOptions, EsState } from "./es.ts";

// One ES training loop for the rlTrain CLI and the Arena worker: score candidates over the envs on shared seeds, step, check on held-out seeds.

export const HELD_BASE = 0x5eed0000; // held-out seeds are HELD_BASE + k; training seeds are drawn below it, so they never meet
export const heldSeeds = (count: number): number[] => Array.from({ length: count }, (_, k) => HELD_BASE + k);

export interface RlTask {
  env: number; // index into the run's envs
  genome: Float32Array;
  seed: number;
}

// Plays episodes and returns their rewards in task order (an RlPool, or anything that runs episodes).
export interface Scorer {
  rewards(tasks: readonly RlTask[], background?: boolean): Promise<number[]>; // background: may give way to other calls
  setLeague?(genomes: readonly Float32Array[]): void; // self-play rivals for the episodes that follow
  rollouts?(tasks: readonly RolloutTask[], lateCritic?: Promise<Float32Array>): Promise<Rollout[]>; // backprop's stochastic episodes, in task order; lateCritic replaces the tasks' null critics
}

const LEAGUE_BESTS = 4; // recent best candidates kept as self-play rivals besides the current weights

export interface Score {
  mean: number; // over the envs
  perEnv: number[]; // each the mean over the seeds
}

// Each genome on every env and seed (the same seeds for all, so candidates meet the same layouts). Sums seed by seed in a fixed
// order, so scores do not depend on how many threads played the episodes.
export async function scoreGenomes(scorer: Scorer, envs: number, genomes: readonly Float32Array[], seeds: readonly number[], whileRunning?: () => void, background = false): Promise<Score[]> {
  const tasks = genomes.flatMap((genome) => Array.from({ length: envs }, (_, env) => seeds.map((seed) => ({ env, genome, seed }))).flat());
  const running = scorer.rewards(tasks, background);
  whileRunning?.(); // the helpers are busy now, so the caller's own work overlaps
  const rewards = await running;
  return genomes.map((_, g) => {
    const perEnv = Array.from({ length: envs }, (_, e) => {
      let sum = 0;
      for (let s = 0; s < seeds.length; s++) sum += rewards[(g * envs + e) * seeds.length + s]! / seeds.length;
      return sum;
    });
    return { mean: perEnv.reduce((a, b) => a + b, 0) / envs, perEnv };
  });
}

export interface StepResult {
  iter: number;
  train: number; // mean reward of the step's candidates
  best: number; // the best candidate's reward
  bestGenome: Float32Array;
}

// What ArenaRun drives: evolution strategies (Trainer) or backprop RL (BackpropTrainer in backpropTrainer.ts).
export interface RlTrainer {
  readonly iter: number;
  readonly theta: Float32Array; // the current (mean) genome
  step(): Promise<StepResult>;
  settle(): Promise<void>; // resolves once the last step's work that runs elsewhere is done too
  held(seeds: readonly number[]): Promise<Score>; // scores the weights as they are at the call. The next step may run meanwhile, but no second step and no setEnvs
  setEnvs(scorer: Scorer, envs: readonly EnvSpec[]): void;
}

export interface TrainerState {
  es: EsState;
  rng: number;
  nextSeeds: number[] | null;
  bests: number[][];
}

export class Trainer implements RlTrainer {
  readonly es: Es;
  private readonly rng: StatefulRng;
  private scorer: Scorer;
  private envs: number;
  private readonly bests: Float32Array[] = [];
  private readonly episodes: number;
  private nextSeeds: number[] | null = null;

  // envs: how many envs each candidate plays; episodes: fresh training seeds per step, shared by all candidates and envs.
  constructor(genome: Float32Array, options: Partial<EsOptions>, scorer: Scorer, envs: number, episodes: number, seed: number) {
    this.es = new Es(genome, options);
    this.rng = createRng(deriveSeed(seed, 0xe5));
    this.scorer = scorer;
    this.envs = envs;
    this.episodes = episodes;
  }

  // Plays the next steps on other envs (paused Arena runs can add or drop envs); the weights carry on.
  setEnvs(scorer: Scorer, envs: readonly EnvSpec[]): void {
    this.scorer = scorer;
    this.envs = envs.length;
  }

  // Resume state between steps: the ES state, the rng and the seeds drawn ahead (opt-in, JSON safe).
  save(): TrainerState {
    return { es: this.es.save(), rng: this.rng.state, nextSeeds: this.nextSeeds, bests: this.bests.map((b) => Array.from(b)) };
  }

  load(s: TrainerState): void {
    assertFinite("trainer rng", s.rng);
    if (s.nextSeeds) assertFinite("trainer seed", s.nextSeeds);
    if (s.nextSeeds && s.nextSeeds.length !== this.episodes) throw new Error("trainer state does not fit (the seeds drawn ahead are for another number of episodes)");
    for (const b of s.bests) {
      if (b.length !== this.es.theta.length) throw new Error("trainer state does not fit");
      assertFinite("trainer best genome", b);
    }
    this.es.load(s.es);
    this.rng.state = s.rng;
    this.nextSeeds = s.nextSeeds;
    this.bests.length = 0;
    for (const b of s.bests) this.bests.push(Float32Array.from(b));
  }

  get iter(): number {
    return this.es.step;
  }

  get theta(): Float32Array {
    return this.es.theta;
  }

  // Self-play rivals: the current weights and the best candidates of the last few steps.
  private sendLeague(): void {
    this.scorer.setLeague?.([this.es.theta, ...this.bests]);
  }

  private drawSeeds(): number[] {
    return Array.from({ length: this.episodes }, () => this.rng.int(HELD_BASE)); // fresh layouts each step, so none is learned by heart
  }

  // Only step draws from rng: seeds, then noise, per step. The next step's are drawn during this step's episodes, in the same order.
  async step(): Promise<StepResult> {
    this.sendLeague();
    const seeds = this.nextSeeds ?? this.drawSeeds();
    this.nextSeeds = null;
    const candidates = this.es.ask(this.rng);
    const rewards = (
      await scoreGenomes(this.scorer, this.envs, candidates, seeds, () => {
        this.nextSeeds = this.drawSeeds();
        this.es.prepare(this.rng);
      })
    ).map((s) => s.mean);
    this.es.tell(rewards);
    let best = 0;
    for (let k = 1; k < rewards.length; k++) if (rewards[k]! > rewards[best]!) best = k;
    this.bests.unshift(candidates[best]!);
    this.bests.length = Math.min(this.bests.length, LEAGUE_BESTS);
    return { iter: this.es.step, train: rewards.reduce((a, b) => a + b, 0) / rewards.length, best: rewards[best]!, bestGenome: candidates[best]! };
  }

  async settle(): Promise<void> {} // a step leaves nothing running

  // The current genome on the held-out seeds. The next step sends the same league again.
  async held(seeds: readonly number[]): Promise<Score> {
    this.sendLeague();
    return (await scoreGenomes(this.scorer, this.envs, [Float32Array.from(this.es.theta)], seeds, undefined, true))[0]!;
  }
}
