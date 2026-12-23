// How canvas code reads the colour tokens of base.css: name here, [token, its value]. The value stands in where there is no stylesheet (tests).
export const COLOR_TOKENS = {
  text: ["--text", "#e6f4ea"],
  textSoft: ["--text-soft", "#d6e4dc"],
  label: ["--muted", "#8fae9f"], // axis and label text
  axis: ["--axis", "rgba(143, 174, 159, 0.5)"],
  grid: ["--grid", "rgba(143, 174, 159, 0.15)"],
  plot: ["--plot", "rgba(3, 12, 9, 0.35)"], // the plot area behind the lines
  baseline: ["--baseline", "rgba(230, 244, 234, 0.55)"], // the start value's dashed line and name
  best: ["--c-green", "#3ddc97"],
  train: ["--c-sky", "#7dd3fc"],
  trainSoft: ["--c-sky-soft", "rgba(125, 211, 252, 0.6)"],
  gold: ["--c-gold", "#fbbf24"],
  down: ["--c-red", "#f87171"],
  food: ["--c-food", "#4ade80"],
  poison: ["--c-poison", "#e040fb"],
  prey: ["--c-prey", "#60a5fa"],
  predator: ["--c-red", "#f87171"],
  winterBand: ["--winter-band", "rgba(150, 190, 235, 0.22)"],
  winterLine: ["--winter-line", "rgba(150, 190, 235, 0.75)"],
  node: ["--brain-node", "#153427"],
  nodeEmpty: ["--brain-node-empty", "#0f241b"],
  ring: ["--brain-ring", "#2c5744"],
  track: ["--brain-track", "rgba(44, 87, 68, 0.5)"],
  positive: ["--brain-positive", "#ff6b6b"], // six hex digits, brainView.ts adds the alpha
  negative: ["--brain-negative", "#4ea8ff"],
  plate: ["--brain-plate", "rgba(8, 20, 15, 0.8)"], // behind the word "dead"
  shortNode: ["--brain-short-node", "#33301a"], // short-term memory units
  shortRing: ["--brain-short-ring", "#a88a3c"],
  shortText: ["--brain-short-text", "#e9c46a"],
  longNode: ["--brain-long-node", "#27243f"], // long-term
  longRing: ["--brain-long-ring", "#7766b8"],
  longText: ["--brain-long-text", "#a99cf0"],
} as const satisfies Record<string, readonly [token: string, value: string]>;

export type ThemeColors = Readonly<Record<keyof typeof COLOR_TOKENS, string>>;

let cached: ThemeColors | null = null;

// Read once: cheap enough for every frame, and always the same object.
export function themeColors(): ThemeColors {
  if (cached) return cached;
  const style = typeof document === "undefined" ? null : getComputedStyle(document.documentElement);
  const read = ([token, fallback]: readonly [string, string]): string => style?.getPropertyValue(token).trim() || fallback;
  return (cached = Object.fromEntries(Object.entries(COLOR_TOKENS).map(([name, t]) => [name, read(t)])) as ThemeColors);
}
