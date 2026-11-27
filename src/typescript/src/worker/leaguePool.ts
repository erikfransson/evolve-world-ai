import { Worker } from "node:worker_threads";
import { LeaguePoolImpl, inlineLeaguePort } from "./leaguePoolCore.ts";
import type { LeaguePool, LeaguePort } from "./leaguePoolCore.ts";

export * from "./leaguePoolCore.ts"; // the browser-safe part (the pool, the helper body, the in-process port) lives there

// Pool over helper worker_threads, or the caller's own thread for one. Call close() so the process can exit.
export function createLeaguePool(threads: number): LeaguePool {
  if (!Number.isInteger(threads) || threads < 1) throw new Error("threads must be a positive integer");
  if (threads === 1) return new LeaguePoolImpl([inlineLeaguePort()]);
  return new LeaguePoolImpl(workerPorts(threads, () => new Worker(new URL("./leagueHelperNode.ts", import.meta.url))));
}

// Ports over n new workers; if one fails to start, the ones already running are terminated.
export function workerPorts(n: number, spawn: () => Worker): LeaguePort[] {
  const workers: Worker[] = [];
  try {
    for (let i = 0; i < n; i++) workers.push(spawn());
  } catch (error) {
    for (const w of workers) void w.terminate();
    throw error;
  }
  return workers.map((worker) => ({
    post: (msg, transfer) => worker.postMessage(msg, (transfer ?? []) as ArrayBuffer[]),
    onMessage: (callback) => { worker.on("message", callback); },
    onError: (callback) => {
      worker.on("error", callback);
      worker.on("exit", (code) => callback(new Error(`league helper exited with code ${code}`)));
    },
    terminate: () => { void worker.terminate(); },
  }));
}
