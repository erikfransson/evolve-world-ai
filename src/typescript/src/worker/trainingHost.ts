import { loadPool } from "../sim/seedPool.ts";
import type { PoolEntry } from "../sim/seedPool.ts";
import type { Library } from "../sim/rl/env.ts";
import { parseLibrary, withFounders } from "../sim/rl/library.ts";
import { parseFounders } from "../live/founders.ts";
import type { Founder } from "../live/founders.ts";
import type { TrainingRun } from "./trainingRun.ts";

// The body of the Arena's and the Self-play tab's workers: loads the seed pool, the library and the Live founders, and runs one training run (the page
// makes a new worker for every run, so a run never meets messages of an older one).

export interface TrainingAssets {
  pool: PoolEntry[] | null;
  library: Library; // with the founders
  founders: Founder[];
}
interface Urls {
  poolUrl: string;
  libraryUrl: string;
  foundersUrl?: string;
}

const FETCH_TIMEOUT_MS = 20_000; // a stalled download counts as a missing one (as POOL_TIMEOUT_MS in seedPool)
const fetchJson = (url: string): Promise<unknown> => fetch(url, { signal: AbortSignal.timeout?.(FETCH_TIMEOUT_MS) }).then((r) => (r.ok ? r.json() : null));

// A missing library leaves the league rivals random.
async function loadAssets(urls: Urls): Promise<TrainingAssets> {
  const [pool, library, founders] = await Promise.all([
    loadPool(urls.poolUrl),
    fetchJson(urls.libraryUrl).then(parseLibrary).catch((): Library => parseLibrary(null)),
    urls.foundersUrl === undefined ? [] : fetchJson(urls.foundersUrl).then((d) => parseFounders(d)).catch((): Founder[] => []),
  ]);
  return { pool, library: withFounders(library, founders), founders };
}

export function hostTraining<Start extends Urls & { type: "start" }, Msg extends { type: string }, Run extends TrainingRun>(make: (start: Start, assets: TrainingAssets) => Run, apply: (run: Run, msg: Msg) => void): void {
  const report = (error: unknown): void => self.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
  let started = false;
  let run: Run | null = null;
  const early: Msg[] = []; // messages that arrive while the assets still load, applied once the run exists

  const start = async (msg: Start): Promise<void> => {
    const r = (run = make(msg, await loadAssets(msg)));
    for (const m of early) apply(r, m);
    try {
      await r.run();
    } catch (error) {
      r.stop();
      throw error;
    }
  };

  // Anything that escapes a run's own error handling still reaches the page with its message.
  self.addEventListener("error", (e) => {
    e.preventDefault();
    report(e.error ?? e.message);
  });
  self.addEventListener("unhandledrejection", (e) => {
    e.preventDefault();
    report(e.reason);
  });

  self.onmessage = (e: MessageEvent<Start | Msg>) => {
    const msg = e.data;
    if (msg.type === "start") {
      if (!started) start(msg as Start).catch(report);
      started = true;
    } else if (run) apply(run, msg as Msg);
    else early.push(msg as Msg);
  };
}
