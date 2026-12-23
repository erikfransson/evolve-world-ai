import { trainCritic } from "../sim/rl/criticTrain.ts";
import type { CriticJob, CriticResult, CriticRunner } from "../sim/rl/criticTrain.ts";
import type { Port } from "./port.ts";

// Trains the critic's half of the PPO updates on a worker of its own (Critic.setRunner), while the main thread trains the policy and the
// rollout helpers play the next round. Once the policy is done the main thread only waits, which leaves this worker a core.

export type CriticReply = CriticResult | { error: string };
export type CriticPort = Port<CriticJob, CriticReply>;

// Body of the worker, shared by the browser and Node entries.
export function criticHelper(job: CriticJob): CriticReply {
  try {
    return trainCritic(job);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function criticRunner(port: CriticPort): CriticRunner {
  let running: { resolve: (r: CriticResult) => void; reject: (e: unknown) => void } | null = null;
  let broken: { error: unknown } | null = null;
  let closed = false;
  const fail = (error: unknown): void => {
    if (closed) return; // the exit that close() causes
    broken ??= { error };
    running?.reject(error);
    running = null;
  };
  port.onError(fail);
  port.onMessage((reply) => {
    if ("error" in reply) return fail(new Error(reply.error));
    running?.resolve(reply);
    running = null;
  });
  return {
    run: (job) =>
      new Promise((resolve, reject) => {
        if (broken) return reject(broken.error);
        running = { resolve, reject };
        port.post(job);
      }),
    close: () => {
      closed = true;
      port.terminate();
    },
  };
}
