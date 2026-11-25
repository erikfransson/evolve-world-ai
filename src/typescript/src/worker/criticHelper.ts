import { Worker } from "node:worker_threads";
import { CriticOffload, FLAG_DEAD } from "../sim/rl/criticOffload.ts";
import type { CriticBegin } from "../sim/rl/criticOffload.ts";

// A critic helper thread for Ppo.setCriticOffload (node only; the browser keeps the one-thread update). Call close() so the process can exit.
// The worker's 'error' and 'exit' set the dead flag the waiting caller checks (a blocked caller never sees events) and keep the error from crashing the process.
export function createCriticOffload(): CriticOffload {
  const flags = new SharedArrayBuffer(16);
  const w = new Worker(new URL("./criticHelperNode.ts", import.meta.url), { workerData: { flags } });
  const dead = new Int32Array(flags);
  const die = (): void => { Atomics.store(dead, FLAG_DEAD, 1); };
  w.on("error", (e) => { die(); console.error("critic helper error", e); });
  w.on("exit", die);
  w.unref();
  return new CriticOffload({ flags, post: (msg: CriticBegin) => w.postMessage(msg), close: () => { void w.terminate(); } });
}
