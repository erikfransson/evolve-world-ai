import type { StoredLearner } from "../sim/rl/library.ts";
import type { CoreOptions, RoundLog } from "../sim/rl/selfplayCore.ts";
import type { HeldScore } from "../sim/rl/heldScore.ts";
import type { Regime } from "../sim/rl/selfplayWorlds.ts";

// Messages between the Arena's Self-play tab and its worker (selfPlayWorker.ts).

// The settings the tab sets (crowd and seconds, 0 as drawn, are for tests and probes); the run keeps each within its range (selfPlayRun.ts) and takes the rest from CORE_DEFAULTS.
export type SelfPlaySettings = Partial<Pick<CoreOptions, "worlds" | "lr" | "criticLr" | "epochs" | "gamma" | "lambda" | "foodReward" | "killReward" | "poisonCost" | "snapshotEvery" | "entropy" | "crowd" | "seconds" | "sampleCap" | "minibatch" | "lrDecay" | "lrEnd" | "anchor" | "criticWarmup">> & { regimes: Regime[] };

export interface SelfPlayPreset {
  id: string;
  description: string;
  settings: Omit<SelfPlaySettings, "regimes">;
}

// "Recommended" is the best T11 training setting (all samples, minibatch 1024, lr decaying to 0.1x over 300 rounds, anchor 0.002); "Gentle" (lr 1e-3, 2 epochs) keeps a tuned founder.
export const SELFPLAY_PRESETS: readonly SelfPlayPreset[] = [
  { id: "recommended", description: "Learning rate 0.003 falling to a tenth over 300 rounds, 4 epochs, food bonus 0.3 and poison cost 0.3, with a pull back toward the start. Learns fastest and holds its gains, but can move a tuned founder away from what it already does well.", settings: { worlds: 4, lr: 3e-3, criticLr: 3e-3, epochs: 4, gamma: 0.995, lambda: 0.95, foodReward: 0.3, poisonCost: 0.3, sampleCap: 0, minibatch: 1024, lrDecay: 300, lrEnd: 0.1, anchor: 0.002 } },
  { id: "gentle", description: "Learning rate 0.001, 2 epochs. Slower, and keeps a founder close to its level while it adapts.", settings: { worlds: 4, lr: 1e-3, criticLr: 3e-3, epochs: 2, gamma: 0.995, lambda: 0.95, foodReward: 0.3, poisonCost: 0.3 } },
];

export const HELD_EVERY_DEFAULT = 10; // rounds between held-out checks
export const HELD_SEEDS_DEFAULT = 12; // seeds per Founders env

export type SelfPlayIn =
  | {
      type: "start";
      learner: StoredLearner;
      settings: SelfPlaySettings;
      leagueFounders: boolean; // the Live founders as frozen league members (needs the founders file)
      seed: number;
      rounds: number; // stops after this many rounds; 0: runs until Stop
      heldEvery: number; // rounds between held-out checks
      heldSeeds: number; // seeds per Founders env
      gentle?: boolean;
      poolUrl: string;
      libraryUrl: string;
      foundersUrl: string;
    }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "stop" } // ends after the round in progress; the worker then sends the latest learner and done
  | { type: "gentle"; on: boolean };

export interface LeagueRow {
  id: string;
  role: string;
  w: number; // mean win share against the members it met
  met: number;
}

export type SelfPlayOut =
  | { type: "ready"; held: HeldScore; members: number; poolMissing: boolean; foundersMissing: boolean }
  | { type: "round"; log: RoundLog }
  | { type: "held"; round: number; score: HeldScore; best: boolean } // best: the highest survival so far, its learner follows
  | { type: "learner"; round: number; which: "best" | "latest"; learner: StoredLearner }
  | { type: "league"; round: number; rows: LeagueRow[] }
  | { type: "done"; round: number }
  | { type: "note"; message: string }
  | { type: "error"; message: string };
