import type { Regime } from "../sim/rl/selfplayWorlds.ts";
import { REGIMES } from "../sim/rl/selfplayWorlds.ts";
import { HELD_EVERY_DEFAULT, SELFPLAY_PRESETS } from "../worker/selfPlayProtocol.ts";
import type { SelfPlaySettings } from "../worker/selfPlayProtocol.ts";
import { range } from "./settingsForm.ts";
import type { FormSpec, Section } from "./settingsForm.ts";

// The Self-play tab's settings, built by buildForm like the Arena's other forms (ids start with "sp", as the Arena's own form ids stay free).

export interface SelfPlayConfig {
  worlds: number; // worlds per round
  lr: number;
  epochs: number;
  foodReward: number;
  killReward: number; // reward per kill, 0 off
  poisonCost: number;
  heldEvery: number; // rounds between held-out checks
  rounds: number; // 0: until Stop
}

const first = SELFPLAY_PRESETS[0]!.settings;
export const DEFAULT_SELFPLAY: SelfPlayConfig = { worlds: first.worlds!, lr: first.lr!, epochs: first.epochs!, foodReward: first.foodReward!, killReward: 0, poisonCost: first.poisonCost!, heldEvery: HELD_EVERY_DEFAULT, rounds: 0 };

// The settings a preset sets, on top of the form's other fields.
export const presetConfig = (id: string, base: SelfPlayConfig = DEFAULT_SELFPLAY): SelfPlayConfig => {
  const s = SELFPLAY_PRESETS.find((p) => p.id === id)?.settings;
  return s ? { ...base, worlds: s.worlds!, lr: s.lr!, epochs: s.epochs!, foodReward: s.foodReward!, poisonCost: s.poisonCost! } : base; // the long-run settings (decay, anchor) ride with the preset id, not the form
};

const PRESET_KEYS = ["worlds", "lr", "epochs", "foodReward", "poisonCost"] as const; // the preset settings the form shows

// The preset whose settings the form shows, or null once a field was changed away from all of them.
export const matchPreset = (c: SelfPlayConfig): string | null =>
  SELFPLAY_PRESETS.find((p) => PRESET_KEYS.every((k) => Math.abs(c[k] - p.settings[k]!) <= 1e-9 * Math.max(1, Math.abs(p.settings[k]!))))?.id ?? null;

// The preset behind the form: the one it matches, else the last one shown (an edited Gentle keeps Gentle's long-run settings), else null.
export const presetFor = (c: SelfPlayConfig, last: string | null): string | null => matchPreset(c) ?? last;

// The worker's settings for a form and the world types ticked (the preset's gamma and lambda stay as set there).
export function settingsOf(c: SelfPlayConfig, regimes: readonly Regime[], preset: string | null): SelfPlaySettings {
  const p = SELFPLAY_PRESETS.find((x) => x.id === (preset ?? SELFPLAY_PRESETS[0]!.id))!.settings;
  return { regimes: [...regimes], worlds: c.worlds, lr: c.lr, criticLr: p.criticLr, sampleCap: p.sampleCap, minibatch: p.minibatch, lrDecay: p.lrDecay, lrEnd: p.lrEnd, anchor: p.anchor, epochs: c.epochs, gamma: p.gamma, lambda: p.lambda, foodReward: c.foodReward, killReward: c.killReward, poisonCost: c.poisonCost };
}

export const REGIME_TEXT: Record<Regime, { name: string; text: string }> = {
  plains: { name: "Plains", text: "Open ground with a fair share of food and some poison." },
  hub: { name: "Hub", text: "Most of the food lies in one patch in the middle, and the bodies start at the edges." },
  raid: { name: "Raid", text: "A group of raiders starts together, and poison is plentiful." },
  famine: { name: "Famine", text: "A wide, empty world where food is far apart and many bodies starve." },
  blight: { name: "Blight", text: "Two stings of poison for every bite of food. Read the ground before eating." },
  mire: { name: "Mire", text: "Slow mud patches across the ground make travelling costly." },
  season: { name: "Season", text: "Food growth drops in winter and comes back in summer." },
  brawl: { name: "Brawl", text: "A small, crowded arena where bodies ram each other for energy." },
  ambush: { name: "Ambush (extra)", text: "A wide world with little food at first and most of it arriving later, one item at a time." },
  explore: { name: "Explore (extra)", text: "A huge world with all the food in a few far-apart rich patches that never regrow." },
  predation: { name: "Predation (extra)", text: "A small arena where some bodies start weak and a kill pays 60 energy. Works best with a kill bonus." },
  hunt: { name: "Hunt (extra)", text: "Like Predation, but half the bodies are still, weak dummy prey and some are well-fed decoys. A kill pays 60 energy. Works best with a kill bonus." },
  roam: { name: "Roam (extra)", text: "Small food clusters about a ray length or two apart (closer for very long rays). Eat one empty, then leave and find the next one out of sight, again and again." },
  search: { name: "Search (extra)", text: "A big world where the bodies start together and nearly all the food lies in one to three patches out of sight. Slow, wide sweeps beat a straight run." },
};
export const DEFAULT_REGIMES: readonly Regime[] = REGIMES; // the eight ticked at first; the extra ones are opt-in
export const DEFAULT_START_FOUNDER = "grazer"; // the Founder the tab opens on
export const PREDATION_KILL = 0.36; // suggested kill bonus with predation or hunt worlds

const sp = range<SelfPlayConfig>;
const SECTIONS: readonly Section<SelfPlayConfig>[] = [
  {
    title: "Settings",
    fields: [
      sp({ id: "spWorlds", advanced: true, label: "Worlds per round", tip: "Crowd worlds played, and learned from, every round. More is steadier and slower.", min: 1, max: 8, step: 1, get: (c) => c.worlds, set: (c, v) => { c.worlds = v; } }),
      sp({ id: "spLr", advanced: true, label: "Learning rate", tip: "How far each update moves the brain. A higher rate learns faster and can move a tuned creature away from what it already does well.", min: 0.0005, max: 0.01, step: 0.0005, fmt: "dens4", get: (c) => c.lr, set: (c, v) => { c.lr = v; } }),
      sp({ id: "spEpochs", advanced: true, label: "Epochs per update", tip: "Passes over each round's experience. More learns more from it and drifts further per update.", min: 1, max: 8, step: 1, get: (c) => c.epochs, set: (c, v) => { c.epochs = v; } }),
      sp({ id: "spFood", advanced: true, label: "Food bonus", tip: "Reward per bite of food on top of the reward for staying alive.", min: 0, max: 1, step: 0.05, fmt: "dens", get: (c) => c.foodReward, set: (c, v) => { c.foodReward = v; } }),
      sp({ id: "spKill", advanced: true, label: "Kill bonus", tip: "Reward per kill, on top of the reward for staying alive. 0 is off. About 0.36 suits the Predation worlds.", min: 0, max: 1, step: 0.02, fmt: "dens", get: (c) => c.killReward, set: (c, v) => { c.killReward = v; } }),
      sp({ id: "spPoison", advanced: true, label: "Poison cost", tip: "Reward lost per poison bite. 0.3 prices a poison bite like a food bite's gain lost.", min: 0, max: 1, step: 0.05, fmt: "dens", get: (c) => c.poisonCost, set: (c, v) => { c.poisonCost = v; } }),
      sp({ id: "spCheck", label: "Check every (rounds)", tip: "The creature plays the Live founders' worlds on fixed seeds and is scored. The best creature by that score is the one kept.", min: 1, max: 50, step: 1, get: (c) => c.heldEvery, set: (c, v) => { c.heldEvery = v; } }),
      sp({ id: "spRounds", label: "Stop after (rounds)", tip: "The run ends after this many rounds. 0 runs until you press Stop.", min: 0, max: 20000, step: 100, get: (c) => c.rounds, set: (c, v) => { c.rounds = v; } }),
    ],
  },
];
export const SELFPLAY_FORM: FormSpec<SelfPlayConfig> = { sections: SECTIONS, defaults: DEFAULT_SELFPLAY };
