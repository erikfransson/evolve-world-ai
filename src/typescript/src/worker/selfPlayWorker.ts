import { loadPool } from "../sim/seedPool.ts";
import type { PoolEntry } from "../sim/seedPool.ts";
import type { Library } from "../sim/rl/env.ts";
import { parseLibrary, withFounders } from "../sim/rl/library.ts";
import { parseFounders } from "../live/founders.ts";
import type { Founder } from "../live/founders.ts";
import { createBrowserLeaguePool } from "./browserPool.ts";
import { defaultThreads } from "./evalPool.ts";
import { SelfPlayRun } from "./selfPlayRun.ts";
import type { Assets } from "./selfPlayRun.ts";
import type { SelfPlayIn, SelfPlayOut } from "./selfPlayProtocol.ts";

// The Self-play tab's worker: loads the seed pool, the library and the Live founders once, and runs one SelfPlayRun (the page makes a
// new worker for every run, so a run never meets messages of an older one).

const post = (msg: SelfPlayOut): void => self.postMessage(msg);
const report = (error: unknown): void => post({ type: "error", message: error instanceof Error ? error.message : String(error) });

const FETCH_TIMEOUT_MS = 20_000; // a stalled download counts as a missing one (as in rlWorker)
const MAX_THREADS = 6; // helper threads at most, whatever the cores
let run: SelfPlayRun | null = null;
let early: SelfPlayIn[] = []; // pause, stop and gentle messages that arrive while the assets still load, applied once the run exists
let assets: Promise<Assets> | undefined;

const fetchJson = (url: string): Promise<unknown> => fetch(url, { signal: AbortSignal.timeout?.(FETCH_TIMEOUT_MS) }).then((r) => (r.ok ? r.json() : null));

const loadAssets = (poolUrl: string, libraryUrl: string, foundersUrl: string): Promise<Assets> =>
  (assets ??= Promise.all([
    loadPool(poolUrl),
    fetchJson(libraryUrl).then(parseLibrary).catch((): Library => parseLibrary(null)),
    fetchJson(foundersUrl).then((d) => parseFounders(d)).catch((): Founder[] => []),
  ]).then(([pool, library, founders]) => ({ pool: pool as PoolEntry[] | null, library: withFounders(library, founders), founders })));

self.addEventListener("error", (e) => {
  e.preventDefault();
  report(e.error ?? e.message);
});
self.addEventListener("unhandledrejection", (e) => {
  e.preventDefault();
  report(e.reason);
});

self.onmessage = (e: MessageEvent<SelfPlayIn>) => {
  const msg = e.data;
  if (msg.type === "start") {
    if (run) return;
    void loadAssets(msg.poolUrl, msg.libraryUrl, msg.foundersUrl)
      .then((loaded) => {
        const cores = navigator.hardwareConcurrency || 2;
        const threads = Math.max(1, Math.min(MAX_THREADS, defaultThreads(cores, msg.gentle ?? false), Number.isFinite(msg.threads) ? msg.threads! : Infinity, msg.settings.worlds ?? 4)); // a helper plays one world at a time, so more helpers than worlds would idle
        const r = (run = new SelfPlayRun(msg, loaded, createBrowserLeaguePool(threads), post));
        for (const m of early) apply(m);
        early = [];
        return r.run();
      })
      .catch(report);
  } else if (run) apply(msg);
  else early.push(msg);
};

function apply(msg: SelfPlayIn): void {
  if (msg.type === "pause") run?.pause();
  else if (msg.type === "resume") run?.resume();
  else if (msg.type === "stop") run?.stop();
  else if (msg.type === "gentle") run?.setGentle(msg.on);
}
