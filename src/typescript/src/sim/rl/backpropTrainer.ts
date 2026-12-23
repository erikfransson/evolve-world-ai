import { layerSizes } from "../brain.ts";
import type { PoolEntry } from "../seedPool.ts";
import type { CriticRunner } from "./criticTrain.ts";
import { layoutConfig } from "./env.ts";
import type { EnvSpec, Learner, Library } from "./env.ts";
import { Ppo } from "./ppo.ts";
import type { PpoOptions } from "./ppo.ts";
import { scoreGenomes } from "./trainer.ts";
import type { RlTrainer, Score, Scorer, StepResult } from "./trainer.ts";

// PPO behind the Trainer interface, for the Arena: updates run on this thread (the critic's half on its runner, if any), the episodes and held-out checks on the scorer's helpers.
// A step is one update; its "best" is the update's best episode and its genome the current policy.
export class BackpropTrainer implements RlTrainer {
  readonly ppo: Ppo;
  private scorer: Scorer;
  private envs: number;

  constructor(learner: Learner, envs: readonly EnvSpec[], options: Partial<PpoOptions>, scorer: Scorer, seed: number, pool: readonly PoolEntry[] | null, library: Library | null, critic: CriticRunner | null = null) {
    this.ppo = new Ppo(envs, learner, layerSizes(layoutConfig(envs[0]!.world), learner.plan), options, seed, pool, library);
    this.ppo.critic.setRunner(critic);
    this.scorer = scorer;
    this.envs = envs.length;
  }

  get iter(): number {
    return this.ppo.iter;
  }

  get theta(): Float32Array {
    return this.ppo.theta;
  }

  setEnvs(scorer: Scorer, envs: readonly EnvSpec[]): void {
    this.scorer = scorer;
    this.envs = envs.length;
    this.ppo.setEnvs(envs);
  }

  async step(): Promise<StepResult> {
    const s = await this.ppo.stepWith(this.scorer);
    return { iter: s.iter, train: s.train, best: s.best, bestGenome: Float32Array.from(this.ppo.theta) };
  }

  settle(): Promise<void> {
    return this.ppo.critic.settle();
  }

  // Self-play rivals are the current policy, as in the updates' episodes (a mirror of the learner).
  async held(seeds: readonly number[]): Promise<Score> {
    const theta = Float32Array.from(this.ppo.theta);
    this.scorer.setLeague?.([theta]); // the updates' episodes do not use it
    return (await scoreGenomes(this.scorer, this.envs, [theta], seeds, undefined, true))[0]!;
  }
}
