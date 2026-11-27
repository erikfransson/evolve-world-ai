import { layerSizes } from "../../src/typescript/src/sim/brain.ts";
import { layoutConfig, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { Ppo, playRollout } from "../../src/typescript/src/sim/rl/ppo.ts";
import type { PpoOptions, Rollout } from "../../src/typescript/src/sim/rl/ppo.ts";
import { createCriticOffload } from "../../src/typescript/src/worker/criticHelper.ts";

const env = { ...envById("nibble")!, seconds: 3 };
const learner = randomLearner(env, 1);
const sizes = layerSizes(layoutConfig(env.world), learner.plan);
const make = (options: Partial<PpoOptions>): Ppo => new Ppo([env], learner, sizes, { episodes: 2, epochs: 3, minibatch: 64, diag: true, ...options }, 7, null, null);
type Inner = { tasks(): Parameters<typeof playRollout>[2][] };
const batch = (ppo: Ppo): Rollout[] => (ppo as unknown as Inner).tasks().map((t) => playRollout(env, learner.plan, t, null, {}));

describe("critic helper thread", () => {
  const off = createCriticOffload();
  afterAll(() => off.close());
  for (const [name, options] of [["plain", {}], ["return norm", { returnNorm: true }], ["early KL stop", { targetKl: 1e-6, returnNorm: true }]] as [string, Partial<PpoOptions>][]) {
    it(`gives the same updates as the one-thread update: ${name}`, () => {
      const a = make(options);
      const b = make(options);
      const g = make(options); // plays the rollouts, so a and b see the same batches
      b.setCriticOffload(off);
      for (let k = 0; k < 3; k++) {
        const rollouts = batch(g);
        a.learn(rollouts);
        b.learn(rollouts);
      }
      expect(JSON.stringify(b.save())).toBe(JSON.stringify(a.save()));
      expect(JSON.stringify(b.lastDiag)).toBe(JSON.stringify(a.lastDiag));
      expect(b.lastEpochs).toBe(a.lastEpochs);
    });
  }

  it("redoes an update on one thread when the helper fails mid-update, and drops the helper", () => {
    const failing = createCriticOffload();
    try {
      let calls = 0, moved = false;
      const a = make({ returnNorm: true });
      const b = make({ returnNorm: true });
      const start = Float32Array.from(b.theta);
      const collect = failing.collect.bind(failing);
      failing.collect = () => {
        if (++calls === 3) {
          moved = b.theta.some((v, i) => v !== start[i]); // two minibatches have stepped the policy
          throw new Error("critic helper failed");
        }
        return collect();
      };
      const g = make({ returnNorm: true });
      b.setCriticOffload(failing);
      for (let k = 0; k < 2; k++) {
        const rollouts = batch(g);
        a.learn(rollouts);
        b.learn(rollouts);
      }
      expect(calls).toBe(3); // the second update ran without the helper
      expect(moved).toBe(true);
      expect(JSON.stringify(b.save())).toBe(JSON.stringify(a.save()));
      expect(JSON.stringify(b.lastDiag)).toBe(JSON.stringify(a.lastDiag));
    } finally {
      failing.close();
    }
  });
});
