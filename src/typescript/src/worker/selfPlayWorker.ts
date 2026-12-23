import { createBrowserCriticRunner, createBrowserLeaguePool } from "./browserPool.ts";
import { defaultThreads } from "./evalPool.ts";
import { SelfPlayRun } from "./selfPlayRun.ts";
import type { Start } from "./selfPlayRun.ts";
import type { SelfPlayIn, SelfPlayOut } from "./selfPlayProtocol.ts";
import { hostTraining } from "./trainingHost.ts";

// The Self-play tab's worker: one SelfPlayRun.

const MAX_THREADS = 6; // helper threads at most, whatever the cores

const post = (msg: SelfPlayOut): void => self.postMessage(msg);

hostTraining<Start, Exclude<SelfPlayIn, Start>, SelfPlayRun>(
  (start, assets) => {
    const threads = Math.max(1, Math.min(MAX_THREADS, defaultThreads(navigator.hardwareConcurrency || 2, start.gentle ?? false), start.settings.worlds ?? 4)); // a helper plays one world at a time, so more helpers than worlds would idle
    return new SelfPlayRun(start, assets, createBrowserLeaguePool(threads), post, createBrowserCriticRunner(threads));
  },
  (run, msg) => {
    if (msg.type === "pause") run.pause();
    else if (msg.type === "resume") run.resume();
    else if (msg.type === "gentle") run.setGentle(msg.on);
    else run.stop();
  },
);
