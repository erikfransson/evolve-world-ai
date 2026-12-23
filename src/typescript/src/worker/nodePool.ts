import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { SimConfig } from "../sim/config.ts";
import { SerialEvaluator } from "../sim/evaluator.ts";
import type { Evaluator } from "../sim/evaluator.ts";
import type { EvalJob, EvalReply } from "./evalPool.ts";
import { PoolEvaluator, defaultThreads } from "./evalPool.ts";
import { ThinkPool } from "./ecoPool.ts";
import type { HelperIn, HelperOut, HelperPort } from "./ecoPool.ts";
import type { CriticJob, CriticRunner } from "../sim/rl/criticTrain.ts";
import { criticRunner } from "./criticRunner.ts";
import type { CriticReply } from "./criticRunner.ts";
import { LeaguePool, inlineLeaguePort } from "./leaguePool.ts";
import type { LeagueIn, LeagueOut } from "./leaguePool.ts";
import type { Port } from "./port.ts";
import { RlPool, inlineRlPort } from "./rlPool.ts";
import type { RlDone, RlJob, RlSetup } from "./rlPool.ts";

// n new worker_threads as ports; if one fails to start, the ones already running are terminated and the error rethrown.
export function nodePorts<In, Out>(n: number, spawn: () => Worker, what: string): Port<In, Out>[] {
  const workers: Worker[] = [];
  try {
    for (let i = 0; i < n; i++) workers.push(spawn());
  } catch (error) {
    for (const worker of workers) void worker.terminate();
    throw error;
  }
  return workers.map((worker) => ({
    post: (msg, transfer) => worker.postMessage(msg, (transfer ?? []) as ArrayBuffer[]),
    onMessage: (callback) => { worker.on("message", callback); },
    onError: (callback) => {
      worker.on("error", callback);
      worker.on("exit", (code) => callback(new Error(`${what} exited with code ${code}`)));
    },
    terminate: () => { void worker.terminate(); },
  }));
}

// The --threads value: undefined gives the default, otherwise a positive integer (throws on anything else).
export function parseThreads(value: string | undefined): number {
  if (value === undefined) return defaultThreads(availableParallelism());
  const threads = Number(value);
  if (!Number.isInteger(threads) || threads <= 0) throw new Error("--threads must be a positive integer");
  return threads;
}

// Ecosystem helper threads. Call close() so the process can exit.
export function createNodeThinkPool(helpers: number): ThinkPool {
  return new ThinkPool(nodeHelperPorts(helpers));
}

// Ports to n new helper worker_threads.
export function nodeHelperPorts(helpers: number): HelperPort[] {
  return nodePorts<HelperIn, HelperOut>(helpers, () => new Worker(new URL("./ecoHelperNode.ts", import.meta.url)), "helper thread");
}

// Pool of worker_threads, or the serial evaluator for one thread. Call close() so the process can exit.
export function createNodeEvaluator(config: SimConfig, threads: number): Evaluator {
  if (threads <= 1) return new SerialEvaluator(config);
  const workers = nodePorts<EvalJob, EvalReply>(threads, () => new Worker(new URL("./evalWorkerNode.ts", import.meta.url)), "evaluation worker");
  return new PoolEvaluator(config, workers);
}

// Pool of RL helper threads, or the caller's own thread for one. Call close() so the process can exit.
export function createNodeRlPool(setup: RlSetup, threads: number): RlPool {
  const ports = threads <= 1 ? [inlineRlPort()] : nodePorts<RlJob, RlDone>(threads, () => new Worker(new URL("./rlHelperNode.ts", import.meta.url)), "RL helper");
  return new RlPool(ports, setup);
}

// Pool of league helper threads, or the caller's own thread for one. Call close() so the process can exit.
export function createLeaguePool(threads: number): LeaguePool {
  if (!Number.isInteger(threads) || threads < 1) throw new Error("threads must be a positive integer");
  return new LeaguePool(threads === 1 ? [inlineLeaguePort()] : nodePorts<LeagueIn, LeagueOut>(threads, () => new Worker(new URL("./leagueHelperNode.ts", import.meta.url)), "league helper"));
}

// A thread for Critic.setRunner, or null (train on the caller's thread) when one thread is wanted. Call close() so the process can exit.
export function createNodeCriticRunner(threads: number): CriticRunner | null {
  if (threads <= 1) return null;
  return criticRunner(nodePorts<CriticJob, CriticReply>(1, () => new Worker(new URL("./criticHelperNode.ts", import.meta.url)), "critic helper")[0]!);
}
