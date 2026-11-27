import { Worker } from "node:worker_threads";
import { CriticOffload, FLAG_DEAD } from "../sim/rl/criticOffload.ts";
import type { CriticBegin } from "../sim/rl/criticOffload.ts";

// A critic helper thread for Ppo.setCriticOffload (node only; the browser keeps the one-thread update). Call close() so the process can exit.
// The worker's 'error' and 'exit' set the dead flag and keep the error from crashing the process. They run on this thread, so a caller blocked inside an update
// sees them only after it returns; a helper that dies mid-update is caught by the wait timeout.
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
