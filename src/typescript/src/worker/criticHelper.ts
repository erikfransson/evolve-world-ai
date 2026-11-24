import { Worker } from "node:worker_threads";
import { CriticOffload } from "../sim/rl/criticOffload.ts";

// A critic helper thread for Ppo.setCriticOffload (node only; the browser keeps the one-thread update). Call close() so the process can exit.
export function createCriticOffload(): CriticOffload {
  const w = new Worker(new URL("./criticHelperNode.ts", import.meta.url));
  w.unref();
  return new CriticOffload({ post: (msg) => w.postMessage(msg), close: () => { void w.terminate(); } });
}
