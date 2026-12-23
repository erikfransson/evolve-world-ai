import { layerSizes } from "../brain.ts";
import { DEFAULT_CONFIG } from "../config.ts";
import type { Creature } from "../creature.ts";
import { createRng } from "../rng.ts";
import type { PoolEntry } from "../seedPool.ts";
import { OUTPUT_SIZE } from "../sensors.ts";
import { earlyWeight, layoutConfig, runEpisode } from "./env.ts";
import type { EnvSpec, Learner, Library } from "./env.ts";
import { Mlp } from "./mlp.ts";
import { MlpForward } from "./mlpBatch.ts";

// One stochastic episode of backprop RL (ppo.ts), turned into training samples.

export const LOG_2PI = Math.log(2 * Math.PI);
const DT = DEFAULT_CONFIG.dt; // the env worlds keep the default tick

// Actions of the policy: turn and thrust, plus every memory target with memoryActions. A rollout reads the count from its logStd's length.
export function policyActions(sizes: readonly number[], memoryActions: boolean | undefined): number {
  return memoryActions === true ? sizes[sizes.length - 1]! : OUTPUT_SIZE;
}
export function checkActions(sizes: readonly number[], actions: number): number {
  if (actions !== OUTPUT_SIZE && actions !== sizes[sizes.length - 1]!) throw new Error("the policy's log-std fits neither turn and thrust nor all outputs");
  return actions;
}

// One stochastic episode to play: everything it needs is in the task, so it runs on any thread and gives the same samples.
export interface RolloutTask {
  env: number; // index into the run's envs
  seed: number; // the episode's world
  noiseSeed: number; // the policy's exploration noise
  theta: Float32Array;
  critic: Float32Array | null; // null: still training, handed to startRollout's finish
  logStd: Float64Array;
  repeat: number;
  everyTick?: boolean; // as PpoOptions.everyTick
  poisonPenalty?: number; // as PpoOptions.poisonPenalty
  gamma: number;
  lambda: number;
  criticHidden: number;
}

// The episode's samples (n = logp.length) with GAE advantages, not yet normalised, and the episode reward.
export interface Rollout {
  obs: Float32Array;
  z: Float64Array;
  logp: Float64Array;
  adv: Float64Array;
  ret: Float64Array;
  reward: number;
}

// GAE over the first n steps of one body's trajectory. g is the discount per decision step (gamma ** repeat).
// lastValue is the value after the last step: 0 when the body died (terminal), the critic's value of the state after it when the episode was only cut off
// (a survivor at the time cap), so a survivor is not scored as if it had died.
export function computeGae(rewards: ArrayLike<number>, values: ArrayLike<number>, n: number, g: number, lambda: number, lastValue: number): { adv: Float64Array; ret: Float64Array } {
  const adv = new Float64Array(n);
  const ret = new Float64Array(n);
  let next = lastValue;
  let gae = 0;
  for (let k = n - 1; k >= 0; k--) {
    gae = rewards[k]! + g * next - values[k]! + g * lambda * gae;
    next = values[k]!;
    adv[k] = gae;
    ret[k] = gae + values[k]!;
  }
  return { adv, ret };
}

// The critic's values of the first n samples in obs, through the kernel where there is one (same numbers).
export function criticValues(sizes: readonly number[], critic: Float32Array, obs: Float32Array, n: number): Float64Array {
  const values = new Float64Array(n);
  const fwd = MlpForward.create(sizes, 1, critic, n);
  if (fwd) {
    for (let k = 0; k < n; k++) fwd.add(obs, k * sizes[0]!);
    fwd.run();
    for (let k = 0; k < n; k++) values[k] = fwd.out[k]!;
    fwd.release();
  } else {
    const net = new Mlp(sizes);
    for (let k = 0; k < n; k++) values[k] = net.forward(critic, obs, k * sizes[0]!)[0]!;
  }
  return values;
}

// Plays one episode with the stochastic policy and turns it into samples with GAE advantages.
export function playRollout(env: EnvSpec, plan: Learner["plan"], task: RolloutTask, pool: readonly PoolEntry[] | null, library: Library): Rollout {
  if (!task.critic) throw new Error("the rollout has no critic");
  return startRollout(env, plan, task, pool, library)(task.critic);
}

// The same in two parts, as the play does not need the critic: plays the episode and returns the finish that takes the values of a critic.
export function startRollout(env: EnvSpec, plan: Learner["plan"], task: RolloutTask, pool: readonly PoolEntry[] | null, library: Library): (critic: Float32Array) => Rollout {
  const { theta, logStd, repeat } = task;
  const sizes = layerSizes(layoutConfig(env.world), plan);
  const d = sizes[0]!;
  const stride = d + 1;
  const A = checkActions(sizes, logStd.length);
  const policyNet = new Mlp(sizes, A);
  const rng = createRng(task.noiseSeed);
  const ticks = Math.round(env.seconds / DT);
  const cap = Math.ceil(ticks / repeat);
  const obs = new Float32Array(cap * stride);
  const z = new Float64Array(cap * A);
  const logp = new Float64Array(cap);
  const rewards = new Float64Array(cap);
  const held = new Float64Array(A); // the held action, or with everyTick the held noise
  const std = Float64Array.from(logStd, Math.exp);
  let n = 0;
  let t = 0;
  let eaten = 0;
  let kills = 0;
  let bites = 0; // poison bites already charged
  const penalty = env.reward.poison === undefined ? task.poisonPenalty ?? 0 : 0; // an env with its own poison cost is not charged twice
  const cost = penalty + (env.reward.poison ?? 0); // the env's own poison cost is in the episode reward, so each bite carries it on its step too
  // Stores the sample for this tick's input and means, and leaves each action's noise (std * eps) in held.
  const sampleAt = (input: Float32Array, u: Float64Array): void => {
    const at = n * stride;
    obs.set(input, at);
    obs[at + d] = 1 - t / ticks;
    let lp = 0;
    for (let a = 0; a < A; a++) {
      const eps = rng.normal();
      held[a] = std[a]! * eps;
      lp += -0.5 * eps * eps - logStd[a]! - 0.5 * LOG_2PI;
      z[n * A + a] = u[a]! + std[a]! * eps;
    }
    logp[n++] = lp;
  };
  // The brain runs on sample ticks only and its sampled action is held.
  const holdAction = (c: Creature): void => {
    if (t % repeat === 0) {
      const input = c.brain.layerActivations()[0]!;
      const u = policyNet.forward(theta, input);
      sampleAt(input, u);
      for (let a = 0; a < A; a++) held[a] = u[a]! + held[a]!;
    }
    for (let a = 0; a < A; a++) c.outputs[a] = Math.tanh(held[a]!);
    t++;
  };
  // The brain runs every tick and only the noise is held; the logp covers the sample's own tick only (an approximation).
  const holdNoise = (c: Creature): void => {
    const input = c.brain.layerActivations()[0]!;
    const u = policyNet.forward(theta, input);
    if (t % repeat === 0) sampleAt(input, u);
    for (let a = 0; a < A; a++) c.outputs[a] = Math.tanh(u[a]! + held[a]!);
    t++;
  };
  const act = task.everyTick === true ? holdNoise : holdAction;
  const w = env.reward;
  const result = runEpisode(env, { plan, genome: theta }, task.seed, pool, library, (eco) => {
    const me = eco.get(0);
    if (!me) return;
    rewards[n - 1]! += ((w.food ?? 0) + (w.early ?? 0) * earlyWeight(t, ticks)) * (me.eaten - eaten) + (w.kill ?? 0) * (me.kills - kills) + (w.survive ?? 0) * DT;
    if (cost !== 0 && me.poisonBites > bites) {
      rewards[n - 1]! -= cost * (me.poisonBites - bites);
      bites = me.poisonBites;
    }
    eaten = me.eaten;
    kills = me.kills;
  }, act);
  // The rest of the reward (food on the dying tick, end energy, time left, rams) comes at the end, so the steps sum to the episode's.
  let sum = 0;
  for (let k = 0; k < n; k++) sum += rewards[k]!;
  // The steps already hold the penalty of the bites the hook saw; the rest (a lethal bite, after which the learner is gone) is charged here.
  rewards[n - 1]! += result.reward - penalty * result.poison - sum;
  // GAE, the episode ending at its last sample (time is in the critic's input, so the horizon is part of the state).
  return (critic) => {
    const values = criticValues([stride, task.criticHidden, 1], critic, obs, n);
    const { adv, ret } = computeGae(rewards, values, n, task.gamma ** repeat, task.lambda, 0);
    // Exact-size copies, so a helper hands over buffers with no slack.
    return { obs: obs.slice(0, n * stride), z: z.slice(0, n * A), logp: logp.slice(0, n), adv, ret, reward: result.reward };
  };
}
