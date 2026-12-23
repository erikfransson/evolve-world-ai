import { ArenaRun } from "./arenaRun.ts";
import type { Start } from "./arenaRun.ts";
import { createBrowserCriticRunner, createBrowserRlPool } from "./browserPool.ts";
import { defaultThreads } from "./evalPool.ts";
import type { RlInMessage, RlOutMessage } from "./rlProtocol.ts";
import { hostTraining } from "./trainingHost.ts";

// The Arena's worker: one ArenaRun.

const post = (msg: RlOutMessage, transfer: Transferable[] = []): void => self.postMessage(msg, { transfer });

hostTraining<Start, Exclude<RlInMessage, Start>, ArenaRun>(
  (start, assets) => {
    if (!start.envs.length) throw new Error("choose at least one environment");
    const threads = Math.min(defaultThreads(navigator.hardwareConcurrency || 2, start.gentle ?? false), Math.max(1, Number.isFinite(start.helpers) ? start.helpers! : Infinity));
    const critic = start.method === "backprop" ? createBrowserCriticRunner(threads) : null;
    return new ArenaRun(start, assets, (setup) => createBrowserRlPool(setup, threads), post, critic);
  },
  (run, msg) => {
    if (msg.type === "pause") run.pause();
    else if (msg.type === "resume") run.resume();
    else if (msg.type === "gentle") run.setGentle(msg.on);
    else if (msg.type === "envs") run.setEnvs(msg.envs);
    else if (msg.type === "show") run.wantShow();
    else run.setPlayback(msg.on);
  },
);
