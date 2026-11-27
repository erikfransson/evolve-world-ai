import { genomeLength, layerSizes } from "../brain.ts";
import type { EcoConfig } from "../ecoConfig.ts";
import { Ecosystem } from "../ecosystem.ts";
import type { CastMember, EcoCreature, ItemSpot } from "../ecosystem.ts";
import { createRng } from "../rng.ts";
import { SenseKernels } from "../wasm/senseKernels.ts";
import { MlpForward } from "./mlpBatch.ts";
import { Mlp, checkActions, computeGae } from "./ppo.ts";
import type { Rollout } from "./ppo.ts";

// Parameter-shared PPO rollout (T11 WP1): one crowd world where every body of a learning group plays the stochastic policy of its group's
// shared weights and keeps its own samples, rewards and GAE, while frozen groups play their genomes as the engine runs them. Every body's
// fate goes into an outcome row, so a league can keep its payoff table. Free of Node imports, so the browser can run it too.

// One group of bodies. The world's cast holds the groups' bodies in group order, so ids run ascending through the groups.
export interface CrowdGroup {
  name: string; // the league member it plays, for the payoff rows
  count: number;
  policy: number | null; // index into CrowdTask.policies when the group learns; null plays the cast genomes as given (frozen)
}

// One drawn world, built by selfplayWorlds.ts (WP2): the engine config with its seed set, the bodies and the item spots.
export interface CrowdWorld {
  config: EcoConfig; // eco.thinkEvery 1, births off
  cast: readonly CastMember[]; // sum of the group counts, in group order; a learning body's genome is replaced by its policy's theta
  items?: readonly ItemSpot[];
  seconds: number;
  groups: readonly CrowdGroup[];
}

// The weights one learning group plays (as Ppo holds them); one policy may serve several groups.
export interface CrowdPolicy {
  theta: Float32Array;
  critic: Float32Array;
  logStd: Float64Array; // one per action: turn and thrust, or every output (PpoOptions.memoryActions, the sampled memory targets go to the engine)
  criticHidden: number;
}

// The survival reward of t11-design §5, per body: perMinute per minute lived, at the end endEnergy x min(1, energy / endEnergyScale)
// for a survivor, minus poisonCost per poison bite (training only), and plus food per food bite (a shaped term, 0 by default).
// energyPotential k adds the potential-based shaping gamma x k x E' - k x E per tick (E the body's energy, 0 once dead), which leaves the
// optimal policy unchanged and credits eating and burning at once instead of at a death beyond the horizon. That optimum is still the
// short horizon's (brake when low, E1c), so energyReward k instead adds k x (E' - E) per tick, a net-energy reward that is not invariant.
export interface SurvivalReward {
  perMinute: number;
  food?: number;
  energyPotential?: number;
  energyReward?: number;
  kill?: number; // per kill (lethal bumps and hunts), a shaped term like food, 0 by default
  endEnergy: number;
  endEnergyScale: number;
  poisonCost: number;
}
export const SURVIVAL_REWARD: SurvivalReward = { perMinute: 1, endEnergy: 0.5, endEnergyScale: 300, poisonCost: 0.15 };

export interface CrowdTask {
  noiseSeed: number; // one noise stream, drawn in id order over the learning bodies on each sample tick
  policies: readonly CrowdPolicy[];
  repeat: number; // ticks one sampled action is held (as PpoOptions.repeat)
  gamma: number; // per tick
  lambda: number; // per decision
  reward?: SurvivalReward; // SURVIVAL_REWARD when left out
  everyTick?: boolean; // as PpoOptions.everyTick: the brain acts every tick on fresh input and only the sampled noise is held (as frozen bodies, t11Bench and Live act)
  bootstrap?: boolean; // a body alive at the time cap ends on V(s_T) instead of 0 (true by default; only a death is terminal)
}

// gamma 0.9997 per tick: a 110 s horizon (t11-design §5). At repeat 3, lambda 0.995 per decision halves after about 138 decisions (13.8 s),
// and with gamma about 11.7 s (0.95 would cut it to 1.3 s, red team item 1); E1 may ablate it.
export const CROWD_DEFAULTS = { repeat: 3, gamma: 0.9997, lambda: 0.995 } as const;

// One body's samples, as Ppo takes them (reward is the body's return, the sum of rewards), plus what tests and diagnostics read.
export interface BodyRollout extends Rollout {
  id: number;
  group: number;
  rewards: Float64Array; // per sample
  boot: number; // V(s_T) the last sample bootstrapped on, 0 after a death (or with bootstrap off)
  vEnd: number; // the critic's V(s_T) at the time cap whether or not it was used, 0 for a body that died or an episode cut short
}

// One body's fate, learning or not. A body alive when the episode stopped early (every learning body dead) is censored at that time.
export interface BodyOutcome {
  id: number;
  group: number;
  life: number; // seconds lived (ticks survived x dt)
  alive: boolean; // alive when the episode stopped
  food: number; // food bites
  poison: number; // poison bites
  kills: number; // lethal bumps it survived plus hunts
  energy: number; // at the stop, 0 when dead
}

export interface CrowdResult {
  rollouts: BodyRollout[][]; // per policy, its bodies in id order
  outcomes: BodyOutcome[]; // every body, in id order
  ticks: number; // ticks played
  full: boolean; // played to the time cap (else every learning body died first)
}

const LOG_2PI = Math.log(2 * Math.PI);

// One kernel set per thread, reused by successive worlds (the Ecosystem resets it).
let spareKernels: SenseKernels | null = null;

interface Body {
  id: number;
  m: EcoCreature | null; // set once the world is built; births are off, so it stays this body's while it lives
  group: number;
  policy: number;
  obs: Float32Array;
  z: Float64Array;
  logp: Float64Array;
  rewards: Float64Array;
  held: Float64Array;
  n: number;
  bites: number; // poison bites already charged
  eaten: number; // food bites already paid
  killed: number; // kills already paid
  energy: number; // energy after the last tick, for the shaping term
  alive: boolean;
}

// Plays one world and returns every learning body's samples with GAE advantages (not normalised) and every body's outcome.
export function playCrowd(world: CrowdWorld, task: CrowdTask): CrowdResult {
  const { config, groups } = world;
  const w = task.reward ?? SURVIVAL_REWARD;
  const repeat = task.repeat;
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("repeat must be a positive integer");
  if (config.eco.thinkEvery !== 1) throw new Error("crowd rollouts need eco.thinkEvery 1 (the inputs must be fresh on every sample tick)");
  const total = groups.reduce((s, g) => s + g.count, 0);
  if (total !== world.cast.length) throw new Error("the cast does not match the group counts");
  const dt = config.dt;
  const ticks = Math.round(world.seconds / dt);
  const cap = Math.ceil(ticks / repeat);
  const groupOf = new Int32Array(total);
  const cast: CastMember[] = [];
  const nets: (Mlp | null)[] = task.policies.map(() => null);
  const strides: number[] = task.policies.map(() => 0);
  const actions: number[] = task.policies.map(() => 0); // per policy
  const bodies: Body[] = [];
  for (let g = 0, id = 0; g < groups.length; g++) {
    const grp = groups[g]!;
    for (let k = 0; k < grp.count; k++, id++) {
      groupOf[id] = g;
      const m = world.cast[id]!;
      if (grp.policy === null) {
        cast.push(m);
        continue;
      }
      const p = task.policies[grp.policy];
      if (!p) throw new Error(`group ${grp.name} has no policy ${grp.policy}`);
      const sizes = layerSizes(config, m.plan);
      const A = (actions[grp.policy] = checkActions(sizes, p.logStd.length));
      const net = (nets[grp.policy] ??= new Mlp(sizes, A));
      if (net.sizes.length !== sizes.length || net.sizes.some((s, i) => s !== sizes[i])) throw new Error("bodies of one policy need one brain layout");
      if (p.theta.length !== genomeLength(sizes)) throw new Error("theta does not fit the plan");
      const stride = sizes[0]! + 1;
      strides[grp.policy] = stride;
      cast.push({ ...m, genome: p.theta });
      bodies.push({ id, group: g, policy: grp.policy, obs: new Float32Array(cap * stride), z: new Float64Array(cap * A), logp: new Float64Array(cap), rewards: new Float64Array(cap), held: new Float64Array(A), m: null, n: 0, bites: 0, eaten: 0, killed: 0, energy: 0, alive: true });
    }
  }
  const critics = task.policies.map((p, i) => (strides[i] ? new Mlp([strides[i]!, p.criticHidden, 1]) : null));
  // The kernel twins of nets and critics (null: the JS forward): a tick's inputs of one policy go through it in one run, a body's samples' values at the end.
  const perPolicy = task.policies.map((_, i) => bodies.filter((b) => b.policy === i).length);
  const fwds = nets.map((net, i) => (net ? MlpForward.create(net.sizes, actions[i]!, task.policies[i]!.theta, perPolicy[i]!) : null));
  const criticFwds = critics.map((net, i) => (net && fwds[i] ? MlpForward.create(net.sizes, 1, task.policies[i]!.critic, cap) : null));
  const rows = new Int32Array(bodies.length); // body k's row in its policy's run on this tick
  const stds = task.policies.map((p) => Float64Array.from(p.logStd, Math.exp));
  const rng = createRng(task.noiseSeed);
  const everyTick = task.everyTick === true;
  const tmpIn = everyTick ? new Float32Array(Math.max(1, ...strides)) : null; // the fresh input on ticks between samples
  const food = w.food ?? 0;
  const kill = w.kill ?? 0;
  const potential = w.energyPotential ?? 0;
  const energyReward = w.energyReward ?? 0;

  const kernels = config.eco.wasm ? (spareKernels ?? SenseKernels.create(config)) : null;
  spareKernels = null;
  const eco = new Ecosystem(config, null, { cast, items: world.items, kernels: kernels ?? undefined });
  const viaKernels = eco.wasm;
  for (const b of bodies) {
    b.m = eco.get(b.id)!;
    b.energy = b.m.creature.state.energy;
  }
  if (viaKernels) for (const b of bodies) if (b.m!.creature.kernelOwner !== kernels) throw new Error("crowd rollout bodies must run on the rollout's kernels (too many rays?)");

  const outcomes: BodyOutcome[] = Array.from({ length: total }, (_, id) => ({ id, group: groupOf[id]!, life: 0, alive: true, food: 0, poison: 0, kills: 0, energy: 0 }));
  const byId: (Body | undefined)[] = new Array(total);
  for (const b of bodies) byId[b.id] = b;
  let t = 0; // the tick being played
  let learnersAlive = bodies.length;
  eco.onDeath = (m) => {
    const o = outcomes[m.id];
    if (!o) return;
    o.life = t * dt; // the ticks it fully survived
    o.alive = false;
    o.food = m.eaten;
    o.poison = m.poisonBites;
    o.kills = m.kills + m.bumpKills;
    o.energy = 0;
    const b = byId[m.id];
    if (b?.alive) {
      b.alive = false;
      learnersAlive--;
      if (w.poisonCost !== 0 && m.poisonBites > b.bites) b.rewards[b.n - 1]! -= w.poisonCost * (m.poisonBites - b.bites); // the lethal bite too
      b.bites = m.poisonBites;
      if (food !== 0 && m.eaten > b.eaten) b.rewards[b.n - 1]! += food * (m.eaten - b.eaten); // food on the dying tick
      b.eaten = m.eaten;
      if (kill !== 0 && m.kills + m.bumpKills > b.killed) b.rewards[b.n - 1]! += kill * (m.kills + m.bumpKills - b.killed);
      b.killed = m.kills + m.bumpKills;
      if (potential !== 0 || energyReward !== 0) b.rewards[b.n - 1]! -= (potential + energyReward) * b.energy;
    }
  };

  // Writes the body's current brain input into out[at ..].
  const readInput = (b: Body, out: Float32Array, at: number): void => {
    const c = b.m!.creature;
    if (viaKernels) kernels!.readInput(c, out, at);
    else out.set(c.brain.layerActivations()[0]!, at);
  };
  const perTick = (w.perMinute * dt) / 60;
  let played = 0;
  for (; t < ticks && learnersAlive > 0; t++) {
    eco.prepareTick();
    eco.sensePhase();
    const sample = t % repeat === 0;
    const f32 = viaKernels ? kernels!.f32 : undefined; // fetched once per tick (growth replaces it)
    for (let k = 0; k < bodies.length; k++) {
      const b = bodies[k]!;
      const fwd = fwds[b.policy];
      if (!b.alive || !fwd) continue;
      if (sample) {
        const at = b.n * strides[b.policy]!;
        readInput(b, b.obs, at);
        rows[k] = fwd.add(b.obs, at);
      } else if (everyTick) {
        readInput(b, tmpIn!, 0);
        rows[k] = fwd.add(tmpIn!, 0);
      }
    }
    if (sample || everyTick) for (const fwd of fwds) fwd?.run();
    for (let k = 0; k < bodies.length; k++) {
      const b = bodies[k]!;
      if (!b.alive) continue;
      const held = b.held;
      const A = held.length;
      const fwd = fwds[b.policy];
      let u: Float64Array | null = null; // the brain's mean on this tick's input (every-tick mode and sample ticks)
      let u0 = 0; // where u starts
      if (fwd && (sample || everyTick)) {
        u = fwd.out;
        u0 = rows[k]! * fwd.outStride;
      }
      if (sample) {
        // As playRollout's holdAction (the brain's mean plus std x eps, held for `repeat` ticks) or with everyTick its holdNoise (only std x eps held).
        const stride = strides[b.policy]!;
        const at = b.n * stride;
        if (!fwd) readInput(b, b.obs, at);
        b.obs[at + stride - 1] = 1 - t / ticks;
        if (!fwd) u = nets[b.policy]!.forward(task.policies[b.policy]!.theta, b.obs, at);
        const std = stds[b.policy]!;
        const logStd = task.policies[b.policy]!.logStd;
        let lp = 0;
        for (let a = 0; a < A; a++) {
          const eps = rng.normal();
          lp += -0.5 * eps * eps - logStd[a]! - 0.5 * LOG_2PI;
          const x = u![u0 + a]! + std[a]! * eps;
          held[a] = everyTick ? std[a]! * eps : x;
          b.z[b.n * A + a] = x;
        }
        b.logp[b.n++] = lp;
      }
      const c = b.m!.creature;
      if (everyTick && !u) {
        readInput(b, tmpIn!, 0);
        u = nets[b.policy]!.forward(task.policies[b.policy]!.theta, tmpIn!, 0);
      }
      const out = c.outputArray(f32);
      const o0 = viaKernels ? kernels!.outputAt(c) : 0;
      // Outputs after turn and thrust are the memory targets the engine's memory update reads (sampled with memoryActions).
      if (everyTick) for (let a = 0; a < A; a++) out[o0 + a] = Math.tanh(u![u0 + a]! + held[a]!);
      else for (let a = 0; a < A; a++) out[o0 + a] = Math.tanh(held[a]!);
    }
    eco.finishTick();
    for (const b of bodies) {
      if (!b.alive) continue;
      const m = b.m!;
      b.rewards[b.n - 1]! += perTick;
      if (potential !== 0 || energyReward !== 0) {
        const e = m.creature.state.energy;
        b.rewards[b.n - 1]! += potential * (task.gamma * e - b.energy) + energyReward * (e - b.energy);
        b.energy = e;
      }
      if (food !== 0 && m.eaten > b.eaten) {
        b.rewards[b.n - 1]! += food * (m.eaten - b.eaten);
        b.eaten = m.eaten;
      }
      if (kill !== 0 && m.kills + m.bumpKills > b.killed) {
        b.rewards[b.n - 1]! += kill * (m.kills + m.bumpKills - b.killed);
        b.killed = m.kills + m.bumpKills;
      }
      if (w.poisonCost !== 0 && m.poisonBites > b.bites) {
        b.rewards[b.n - 1]! -= w.poisonCost * (m.poisonBites - b.bites);
        b.bites = m.poisonBites;
      }
    }
    played = t + 1;
  }
  const full = played === ticks;
  for (const m of eco.members) {
    const o = outcomes[m.id];
    if (!o) continue;
    o.life = played * dt;
    o.food = m.eaten;
    o.poison = m.poisonBites;
    o.kills = m.kills + m.bumpKills;
    o.energy = m.creature.state.energy;
  }
  for (const b of bodies) if (b.alive && w.endEnergy !== 0) b.rewards[b.n - 1]! += w.endEnergy * Math.min(1, outcomes[b.id]!.energy / w.endEnergyScale);

  // A survivor is cut by the time cap, not dead: its last sample bootstraps on the critic at the final state (time left 0).
  const boots = new Float64Array(total);
  const vEnds = new Float64Array(total);
  if (full && bodies.some((b) => b.alive)) {
    eco.prepareTick();
    eco.sensePhase();
    for (const b of bodies) {
      if (!b.alive) continue;
      const stride = strides[b.policy]!;
      const last = new Float32Array(stride);
      readInput(b, last, 0);
      last[stride - 1] = 0;
      vEnds[b.id] = critics[b.policy]!.forward(task.policies[b.policy]!.critic, last)[0]!;
      if (task.bootstrap !== false) boots[b.id] = vEnds[b.id]!;
    }
  }
  if (kernels) spareKernels = kernels;

  const g = task.gamma ** repeat;
  const rollouts: BodyRollout[][] = task.policies.map(() => []);
  for (const b of bodies) {
    const { n } = b;
    const stride = strides[b.policy]!;
    const criticNet = critics[b.policy]!;
    const critic = task.policies[b.policy]!.critic;
    const values = new Float64Array(n);
    const cf = criticFwds[b.policy];
    if (cf) {
      for (let k = 0; k < n; k++) cf.add(b.obs, k * stride);
      cf.run();
      for (let k = 0; k < n; k++) values[k] = cf.out[k]!;
    } else for (let k = 0; k < n; k++) values[k] = criticNet.forward(critic, b.obs, k * stride)[0]!;
    const { adv, ret } = computeGae(b.rewards, values, n, g, task.lambda, boots[b.id]!);
    let sum = 0;
    for (let k = 0; k < n; k++) sum += b.rewards[k]!;
    rollouts[b.policy]!.push({ id: b.id, group: b.group, obs: b.obs.slice(0, n * stride), z: b.z.slice(0, n * b.held.length), logp: b.logp.slice(0, n), adv, ret, reward: sum, rewards: b.rewards.slice(0, n), boot: boots[b.id]!, vEnd: vEnds[b.id]! });
  }
  for (const f of [...fwds, ...criticFwds]) f?.release();
  return { rollouts, outcomes, ticks: played, full };
}

// The share of (a body, b body) pairs, a body of group a and one of group b in this world, where the a body outlived the b body (ties,
// both alive at the stop included, count half), and the pair count; the payoff the league keeps (t11-design §3). Same group: distinct pairs.
export function outlivedShare(outcomes: readonly BodyOutcome[], a: number, b: number): { share: number; pairs: number } {
  let won = 0;
  let pairs = 0;
  for (const x of outcomes) {
    if (x.group !== a) continue;
    for (const y of outcomes) {
      if (y.group !== b || y.id === x.id) continue;
      pairs++;
      if (x.life > y.life) won++;
      else if (x.life === y.life) won += 0.5;
    }
  }
  return { share: pairs ? won / pairs : NaN, pairs };
}
