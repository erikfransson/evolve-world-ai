import type { Brain } from "../sim/brain.ts";
import { EXTRA_INPUTS, FEAT_CREATURE, FEAT_FOOD, FEAT_POISON, INPUT_EXTRA_SHORT, OUTPUT_LABELS, OUTPUT_SIZE, RAY_FEATURE_LABELS } from "../sim/sensors.ts";
import type { InputLayout } from "../sim/sensors.ts";
import { fitCanvas } from "./canvas.ts";
import { themeColors } from "./themeColors.ts";
import type { ThemeColors } from "./themeColors.ts";
import { clamp } from "../sim/mathUtil.ts";

const FEATURE_LETTERS: Record<string, string> = { closeness: "c", food: "f", poison: "p", wall: "w", creature: "o", "seen energy": "e" };
const FEATURE_COLORS = ["textSoft", "food", "poison", "label", "train", "train"] as const satisfies readonly (keyof ThemeColors)[];
const SPECIES = ["prey", "predator"] as const; // the species flags, in the hues of SPECIES_COLORS
// True when ray feature f of n is one of several species flags, labelled by a short upright word.
const isSpeciesFlag = (f: number, n: number): boolean => n > FEATURE_COLORS.length && f >= 4 && f < n - 1;
// Colour of a ray's row label from its inputs at k (features per ray): what it sees, a seen creature in its species'
// colour (the strongest flag of any species), otherwise grey.
export function rayLabelColor(inputs: ArrayLike<number>, k: number, features: number): string {
  const food = inputs[k + FEAT_FOOD]!;
  const poison = inputs[k + FEAT_POISON]!;
  const c = themeColors();
  let flag = -1;
  for (let f = FEAT_CREATURE; f < features - 1; f++) if (inputs[k + f]! > HIT_LEVEL && (flag < 0 || inputs[k + f]! > inputs[k + flag]!)) flag = f;
  if (flag >= 0) return featureColor(flag, features);
  if (food > HIT_LEVEL || poison > HIT_LEVEL) return food >= poison ? c.food : c.poison;
  return c.label;
}

// Colour of ray feature f of n: with one flag per species (n > 6), each flag in its species' colour.
const featureColor = (f: number, n: number): string => themeColors()[f < 4 || n <= FEATURE_COLORS.length ? FEATURE_COLORS[f]! : f === n - 1 ? "train" : SPECIES[f - 4] ?? "train"];
const HIT_LEVEL = 0.5;

const NB = 6; // edge strength buckets per sign, drawn weakest first so strong edges end on top
const MIN_REL = 0.07; // edges below this share of the peak contribution are not drawn
const PEAK_FLOOR = 0.05;
const PEAK_DECAY = 0.985; // slow decay keeps the colour scale from flickering
const PALETTE_STEPS = 16;

const GRID_X = 38; // x of the first feature column
const TALL_GRID_X = 47; // room for a whole word left of the rows of a tall layout
const FEAT_DX = 12;
const IN_RADIUS = 2.6;
const ROW_MAX = 12;
const HEADER_H = 15; // feature header band above the first ray row
const SPECIES_WORD_H = 20; // extra header height for the species columns' upright words ("prey", "pred")
const EXTRA_BELOW = 14; // E S L T labels and padding under the extras row
const EXTRA_WORDS = ["energy", "speed", "side", "turn", "ground"]; // the extras' names when each has a row of its own, in the order of INPUT_EXTRA_LABELS
const TALL_H = 240; // from this height the extras get a row each, if the rows then stay at least TALL_PITCH apart
const TALL_PITCH = 9;
const BLOCK_GAP = 5; // between the rays, the extras and the memory rows of a tall layout
const MARGIN_Y = 6;
const OUT_RADIUS = 8;
const OUT_PITCH = 36;
const GAUGE_GAP = 3;
const MEM_GAP = 6; // from the extras' labels to the first memory row
const MEM_LETTER_H = 11; // band for the S and L letters above the memory targets
const MEM_OUT_PITCH = 10;
const MEM_OUT_RADIUS = 3.4;
const MEM_OUT_DX = 6; // short targets left of the output column, long ones right
const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", sans-serif';
const ROW_FONT = `500 10px ${FONT_FAMILY}`;
const SMALL_FONT = `9px ${FONT_FAMILY}`;
const OUT_FONT = `600 15px ${FONT_FAMILY}`;
const DEAD_FONT = `600 16px ${FONT_FAMILY}`;

// "#rrggbb" with an alpha from 0 to 1.
const withAlpha = (hex: string, a: number): string => hex + Math.round(a * 255).toString(16).padStart(2, "0");

const EDGE_WIDTH = Array.from({ length: NB }, (_, b) => 0.6 + (1.6 * (b + 0.5)) / NB);

// The view's colours. Pairs are indexed by sign (0 negative, 1 positive) or by memory kind (0 short, 1 long).
interface Style {
  colors: ThemeColors;
  sign: readonly [string, string];
  fill: readonly string[][]; // activation overlay per sign, index = round(|a| * PALETTE_STEPS)
  ring: readonly string[];
  glow: readonly string[];
  edge: readonly string[]; // index sign * NB + strength bucket
  memNode: readonly [string, string];
  memRing: readonly [string, string];
  memText: readonly [string, string];
}

function makeStyle(colors: ThemeColors): Style {
  const sign = [colors.negative, colors.positive] as const;
  return {
    colors,
    sign,
    fill: sign.map((hex) => Array.from({ length: PALETTE_STEPS + 1 }, (_, k) => withAlpha(hex, (k / PALETTE_STEPS) ** 0.7))),
    ring: sign.map((hex) => withAlpha(hex, 0.9)),
    glow: sign.map((hex) => withAlpha(hex, 0.55)),
    edge: sign.flatMap((hex) => Array.from({ length: NB }, (_, b) => withAlpha(hex, 0.12 + 0.78 * ((b + 0.5) / NB) ** 1.3))),
    memNode: [colors.shortNode, colors.longNode],
    memRing: [colors.shortRing, colors.longRing],
    memText: [colors.shortText, colors.longText],
  };
}

let sharedStyle: Style | null = null; // the tables are built once, for all views

export interface Layout {
  sizes: readonly number[];
  features: number; // input columns per ray
  w: number;
  h: number;
  xs: Float32Array[]; // per node, since the input grid spans several x
  ys: Float32Array[];
  radius: Float32Array;
  pitch: number; // ray row pitch in CSS px
  rays: number;
  headerY: number;
  extraLabelY: number;
  gridX: number; // x of the first feature column
  extraRows: boolean; // the extras have a row and a word each, instead of one row with letters under it
  outLabelX: number;
  memoryShort: number;
  memoryAt: number; // input index of the first memory unit
  memoryRows: { y: number; long: boolean }[]; // input rows of memory units, for their labels
  memoryOutY: number; // y of the S and L letters above the memory targets
}


// Memory unit k of a brain with memoryShort short units: 0 short, 1 long.
const memoryKind = (k: number, memoryShort: number): number => (k < memoryShort ? 0 : 1);

// The input layer is drawn as one row per ray with one column per ray feature, a row of the extra inputs,
// or in a tall view five rows with a word each, then rows of short and of long memory units. Outputs: turn and thrust, with the memory targets in two short columns below.
// memoryShort defaults to the larger half of the memory units, as memoryUnits splits them.
export function buildLayout(ctx: CanvasRenderingContext2D, sizes: readonly number[], features: number, w: number, h: number, memoryShort?: number): Layout {
  const nIn = sizes[0]!;
  const cols = sizes.length;
  const memory = sizes[cols - 1]! - OUTPUT_SIZE;
  const short = Math.min(memory, memoryShort ?? Math.ceil(memory / 2));
  const long = memory - short;
  const memoryAt = nIn - memory;
  const rays = (memoryAt - EXTRA_INPUTS) / features;
  const perRow = Math.max(features, EXTRA_INPUTS);
  const shortRows = Math.ceil(short / perRow);
  const memRows = shortRows + Math.ceil(long / perRow);
  const memBelow = memRows > 0 ? MEM_GAP + IN_RADIUS : 0;
  const headerH = HEADER_H + (features > FEATURE_COLORS.length ? SPECIES_WORD_H : 0);
  const tallPitch = Math.min(ROW_MAX, (h - 2 * MARGIN_Y - headerH - 2 * BLOCK_GAP - 2 * IN_RADIUS) / Math.max(1, rays + EXTRA_INPUTS + memRows - 1));
  const extraRows = h >= TALL_H && tallPitch >= TALL_PITCH;
  const pitch = extraRows ? tallPitch : clamp((h - 2 * MARGIN_Y - headerH - EXTRA_BELOW - 4 - memBelow) / (rays + 1 + Math.max(0, memRows - 1)), 1, ROW_MAX);
  const gridX = extraRows ? TALL_GRID_X : GRID_X;
  const extraGap = pitch + (extraRows ? BLOCK_GAP : 4);
  const blockH = extraRows ? headerH + (rays + EXTRA_INPUTS + memRows - 1) * pitch + (memRows > 0 ? 2 : 1) * BLOCK_GAP + IN_RADIUS : headerH + (rays - 1) * pitch + extraGap + EXTRA_BELOW + (memRows > 0 ? MEM_GAP + (memRows - 1) * pitch + IN_RADIUS : 0);
  const top = (h - blockH) / 2;
  const row0 = top + headerH;

  const xs: Float32Array[] = [];
  const ys: Float32Array[] = [];
  const radius = new Float32Array(cols);

  const xIn = new Float32Array(nIn);
  const yIn = new Float32Array(nIn);
  for (let r = 0; r < rays; r++) {
    for (let f = 0; f < features; f++) {
      xIn[r * features + f] = gridX + f * FEAT_DX;
      yIn[r * features + f] = row0 + r * pitch;
    }
  }
  const yExtra = row0 + (rays - 1) * pitch + extraGap;
  for (let k = 0; k < EXTRA_INPUTS; k++) {
    xIn[rays * features + k] = gridX + (extraRows ? 0 : perRow - EXTRA_INPUTS + k) * FEAT_DX;
    yIn[rays * features + k] = yExtra + (extraRows ? k * pitch : 0);
  }
  const memoryRows: Layout["memoryRows"] = [];
  const yMem0 = extraRows ? yExtra + EXTRA_INPUTS * pitch + BLOCK_GAP : yExtra + EXTRA_BELOW + MEM_GAP;
  for (let row = 0; row < memRows; row++) memoryRows.push({ y: yMem0 + row * pitch, long: row >= shortRows });
  for (let k = 0; k < memory; k++) {
    const long = memoryKind(k, short) === 1;
    const idx = long ? k - short : k;
    xIn[memoryAt + k] = gridX + (idx % perRow) * FEAT_DX;
    yIn[memoryAt + k] = yMem0 + ((long ? shortRows : 0) + Math.floor(idx / perRow)) * pitch;
  }
  xs.push(xIn);
  ys.push(yIn);
  radius[0] = IN_RADIUS;

  ctx.font = OUT_FONT;
  let labelW = 0;
  for (const l of OUTPUT_LABELS) labelW = Math.max(labelW, ctx.measureText(l).width);
  const outLabelX = w - 8 - labelW;
  const outX = outLabelX - 6 - GAUGE_GAP - 1 - OUT_RADIUS;
  const gridRight = gridX + (perRow - 1) * FEAT_DX;

  for (let c = 1; c < cols - 1; c++) {
    const n = sizes[c]!;
    const x = gridRight + ((outX - gridRight) * c) / (cols - 1);
    const pitchC = Math.min(13, (h - 16) / Math.max(1, n - 1));
    const y = new Float32Array(n);
    const t = h / 2 - ((n - 1) * pitchC) / 2;
    for (let i = 0; i < n; i++) y[i] = t + i * pitchC;
    xs.push(new Float32Array(n).fill(x));
    ys.push(y);
    radius[c] = clamp(0.36 * pitchC, 2, 4.8);
  }

  // Outputs: turn and thrust, then the memory targets in a short and a long column under them.
  const nOut = sizes[cols - 1]!;
  const xOut = new Float32Array(nOut).fill(outX);
  const yOut = new Float32Array(nOut);
  const memDeep = Math.max(short, long);
  const outPitch = memDeep > 0 ? Math.min(OUT_PITCH, 30) : OUT_PITCH;
  const memTop = OUT_RADIUS + GAUGE_GAP + MEM_LETTER_H; // from the thrust centre to the first target
  const memPitch = memDeep > 0 ? clamp((h - 2 * MARGIN_Y - 2 * (OUT_RADIUS + GAUGE_GAP) - outPitch - memTop) / memDeep, 4, MEM_OUT_PITCH) : 0;
  const outH = outPitch + (memDeep > 0 ? memTop + (memDeep - 1) * memPitch + MEM_OUT_RADIUS - OUT_RADIUS - GAUGE_GAP : 0);
  const yTurn = h / 2 - outH / 2;
  yOut[0] = yTurn;
  yOut[1] = yTurn + outPitch;
  for (let k = 0; k < memory; k++) {
    const long = memoryKind(k, short) === 1;
    xOut[OUTPUT_SIZE + k] = outX + (long ? MEM_OUT_DX : -MEM_OUT_DX);
    yOut[OUTPUT_SIZE + k] = yOut[1] + memTop + (long ? k - short : k) * memPitch;
  }
  xs.push(xOut);
  ys.push(yOut);
  radius[cols - 1] = OUT_RADIUS;
  return {
    sizes: sizes.slice(), features, w, h, xs, ys, radius, pitch, rays, headerY: top + 3 + headerH - HEADER_H, extraLabelY: yExtra + IN_RADIUS + 7, gridX, extraRows, outLabelX,
    memoryShort: short, memoryAt, memoryRows, memoryOutY: yOut[1] + OUT_RADIUS + GAUGE_GAP + MEM_LETTER_H / 2 - 1,
  };
}

function fits(layout: Layout | null, sizes: readonly number[], features: number, w: number, h: number, memoryShort: number | undefined): layout is Layout {
  if (layout === null || layout.features !== features || layout.w !== w || layout.h !== h || layout.sizes.length !== sizes.length) return false;
  if (memoryShort !== undefined && layout.memoryShort !== Math.min(memoryShort, sizes[sizes.length - 1]! - OUTPUT_SIZE)) return false;
  for (let i = 0; i < sizes.length; i++) if (layout.sizes[i] !== sizes[i]) return false;
  return true;
}

const TRIALS_LAYOUT = { rayFeatureLabels: RAY_FEATURE_LABELS };

// Redraws the network of one creature on its own canvas, in CSS pixel units.
export class BrainView {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private layout: Layout | null = null;
  private contrib = new Float32Array(0);
  private codes = new Uint8Array(0);
  private readonly codeCounts = new Uint32Array(2 * NB + 1);
  private peak = PEAK_FLOOR;
  private readonly style = (sharedStyle ??= makeStyle(themeColors()));

  zoom = 1; // draws the layout made for a canvas this many times smaller, scaled up: a big canvas then shows a big network, not a small one in the middle

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
  }

  // layout says what the input columns mean, the default is the four ray features of Trials; memoryShort splits the memory units.
  draw(brain: Brain, alive = true, layout: Pick<InputLayout, "rayFeatureLabels"> & Partial<Pick<InputLayout, "memoryShort">> = TRIALS_LAYOUT): void {
    const { canvas, ctx } = this;
    const z = this.zoom;
    const cssW = canvas.clientWidth / z;
    const cssH = canvas.clientHeight / z;
    if (cssW <= 0 || cssH <= 0) return;
    const dpr = fitCanvas(canvas);
    ctx.setTransform(dpr * z, 0, 0, dpr * z, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const sizes = brain.sizes;
    const labels = layout.rayFeatureLabels;
    if (!fits(this.layout, sizes, labels.length, cssW, cssH, layout.memoryShort)) this.layout = buildLayout(ctx, sizes, labels.length, cssW, cssH, layout.memoryShort);
    const placed = this.layout!;
    const acts = brain.layerActivations();

    this.bucketEdges(brain, acts);
    ctx.globalAlpha = alive ? 1 : 0.3;
    this.drawEdges(sizes, placed);
    this.drawNodes(placed, acts);
    this.drawGauges(placed, acts);
    this.drawLabels(placed, labels, acts);
    this.drawKey(cssW, cssH);
    if (!alive) this.drawDead(cssW, cssH);
    ctx.globalAlpha = 1;
  }

  // Classifies each edge by sign and strength of its contribution, weight times source activation.
  private bucketEdges(brain: Brain, acts: readonly Float32Array[]): void {
    const sizes = brain.sizes;
    const layers = sizes.length - 1;
    let total = 0;
    for (let l = 0; l < layers; l++) total += sizes[l]! * sizes[l + 1]!;
    if (this.contrib.length !== total) {
      this.contrib = new Float32Array(total);
      this.codes = new Uint8Array(total);
    }
    const { contrib, codes, codeCounts } = this;

    let maxAbs = 0;
    let e = 0;
    for (let l = 0; l < layers; l++) {
      const nIn = sizes[l]!;
      const nOut = sizes[l + 1]!;
      const w = brain.weights[l]!;
      const src = acts[l]!;
      for (let j = 0; j < nOut; j++) {
        const row = j * nIn;
        for (let i = 0; i < nIn; i++) {
          const c = w[row + i]! * src[i]!;
          contrib[e++] = c;
          const a = c < 0 ? -c : c;
          if (a > maxAbs) maxAbs = a;
        }
      }
    }
    this.peak = Math.max(PEAK_FLOOR, maxAbs, this.peak * PEAK_DECAY);

    codeCounts.fill(0);
    for (let k = 0; k < total; k++) {
      const c = contrib[k]!;
      const rel = Math.abs(c) / this.peak;
      if (rel < MIN_REL) {
        codes[k] = 0;
        continue;
      }
      const b = Math.min(NB - 1, Math.floor(Math.sqrt(rel) * NB));
      const code = 1 + (c < 0 ? 0 : NB) + b;
      codes[k] = code;
      codeCounts[code]!++;
    }
  }

  private drawEdges(sizes: readonly number[], { xs, ys }: Layout): void {
    const { ctx, codes, codeCounts, style } = this;
    const layers = sizes.length - 1;
    ctx.lineCap = "round";
    ctx.globalCompositeOperation = "lighter"; // crossing edges add up to light
    for (let b = 0; b < NB; b++) {
      for (let sign = 0; sign < 2; sign++) {
        const code = 1 + sign * NB + b;
        if (codeCounts[code] === 0) continue;
        ctx.strokeStyle = style.edge[sign * NB + b]!;
        ctx.lineWidth = EDGE_WIDTH[b]!;
        if (b === NB - 1) {
          ctx.shadowBlur = 5;
          ctx.shadowColor = style.glow[sign]!;
        }
        ctx.beginPath();
        let k = 0;
        for (let l = 0; l < layers; l++) {
          const nIn = sizes[l]!;
          const nOut = sizes[l + 1]!;
          const xa = xs[l]!;
          const xb = xs[l + 1]!;
          const ya = ys[l]!;
          const yb = ys[l + 1]!;
          for (let j = 0; j < nOut; j++) {
            for (let i = 0; i < nIn; i++, k++) {
              if (codes[k] !== code) continue;
              ctx.moveTo(xa[i]!, ya[i]!);
              ctx.lineTo(xb[j]!, yb[j]!);
            }
          }
        }
        ctx.stroke();
        ctx.shadowBlur = 0;
      }
    }
    ctx.globalCompositeOperation = "source-over";
    ctx.shadowColor = "transparent";
  }

  // Memory nodes keep their tinted base and ring; activity fills every node alike.
  private drawNodes({ xs, ys, radius, memoryAt, memoryShort }: Layout, acts: readonly Float32Array[]): void {
    const { ctx, style } = this;
    const { node, nodeEmpty, ring } = style.colors;
    ctx.lineWidth = 1;
    const last = ys.length - 1;
    for (let c = 0; c < ys.length; c++) {
      const act = acts[c]!;
      const y = ys[c]!;
      const x = xs[c]!;
      const firstMemory = c === 0 ? memoryAt : c === last ? OUTPUT_SIZE : y.length;
      for (let i = 0; i < y.length; i++) {
        const v = act[i]!;
        const a = v < -1 ? -1 : v > 1 ? 1 : v;
        const mag = a < 0 ? -a : a;
        const sign = a < 0 ? 0 : 1;
        const kind = i < firstMemory ? -1 : memoryKind(i - firstMemory, memoryShort);
        ctx.beginPath();
        ctx.arc(x[i]!, y[i]!, kind >= 0 && c === last ? MEM_OUT_RADIUS : radius[c]!, 0, Math.PI * 2);
        ctx.fillStyle = kind >= 0 ? style.memNode[kind]! : c === 0 && a === 0 ? nodeEmpty : node;
        ctx.fill();
        const step = Math.round(mag * PALETTE_STEPS);
        if (step > 0) {
          ctx.fillStyle = style.fill[sign]![step]!;
          ctx.fill();
        }
        ctx.strokeStyle = kind >= 0 ? style.memRing[kind]! : mag > 0.5 ? style.ring[sign]! : ring;
        ctx.stroke();
      }
    }
  }

  // Output gauges: arc from 12 o'clock sweeping |a| * pi, clockwise when positive.
  private drawGauges({ xs, ys, radius }: Layout, acts: readonly Float32Array[]): void {
    const ctx = this.ctx;
    const c = ys.length - 1;
    const r = radius[c]! + GAUGE_GAP;
    const act = acts[c]!;
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    for (let i = 0; i < act.length && i < OUTPUT_SIZE; i++) {
      const x = xs[c]![i]!;
      const y = ys[c]![i]!;
      ctx.strokeStyle = this.style.colors.track;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();
      const v = act[i]!;
      const a = v < -1 ? -1 : v > 1 ? 1 : v;
      if (Math.abs(a) < 0.02) continue;
      ctx.strokeStyle = this.style.sign[a < 0 ? 0 : 1]!;
      ctx.beginPath();
      ctx.arc(x, y, r, -Math.PI / 2, -Math.PI / 2 + a * Math.PI, a < 0);
      ctx.stroke();
    }
  }

  private drawLabels({ xs, ys, pitch, rays, features, headerY, extraLabelY, gridX, extraRows, outLabelX, memoryRows, memoryShort, memoryOutY }: Layout, labels: readonly string[], acts: readonly Float32Array[]): void {
    const { ctx, style } = this;
    const { label, textSoft } = style.colors;
    const last = ys.length - 1;
    const yIn = ys[0]!;
    const xIn = xs[0]!;
    const inAct = acts[0]!;
    ctx.textBaseline = "middle";

    ctx.font = SMALL_FONT;
    ctx.textAlign = "center";
    for (let f = 0; f < features; f++) {
      ctx.fillStyle = featureColor(f, features);
      if (isSpeciesFlag(f, features)) {
        // Species share initials ("Prey", "Predator"), so their columns get a short word, written upward.
        ctx.save();
        ctx.translate(gridX + f * FEAT_DX, headerY + 4);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = "left";
        ctx.fillText(labels[f]!.slice(0, 4).toLowerCase(), 0, 0);
        ctx.restore();
      } else ctx.fillText(FEATURE_LETTERS[labels[f]!] ?? labels[f]![0]!, gridX + f * FEAT_DX, headerY);
    }
    ctx.fillStyle = label;
    if (!extraRows) for (let k = 0; k < EXTRA_INPUTS; k++) ctx.fillText(INPUT_EXTRA_SHORT[k]!, xIn[rays * features + k]!, extraLabelY);

    // Ray rows light up green for food and magenta for poison, read from the input features.
    ctx.font = ROW_FONT;
    ctx.textAlign = "right";
    const lx = gridX - IN_RADIUS - 5;
    const every = pitch >= 9;
    for (let r = 0; r < rays; r++) {
      const k = r * features;
      const color = rayLabelColor(inAct, k, features);
      const hit = color !== label;
      if (every || r % 2 === 0) {
        ctx.fillStyle = color;
        ctx.fillText(`R${r + 1}`, lx, yIn[k]!);
      } else if (hit) {
        ctx.fillStyle = color;
        ctx.fillRect(lx - 3, yIn[k]! - 1, 3, 2);
      }
    }

    if (extraRows) {
      ctx.fillStyle = label;
      for (let k = 0; k < EXTRA_INPUTS; k++) ctx.fillText(EXTRA_WORDS[k]!, lx, yIn[rays * features + k]!);
    }

    // Memory input rows in their tints; the extras already use S and L.
    for (let r = 0; r < memoryRows.length; r++) {
      const row = memoryRows[r]!;
      if (r > 0 && memoryRows[r - 1]!.long === row.long) continue; // one label per kind
      ctx.fillStyle = style.memText[row.long ? 1 : 0]!;
      ctx.fillText(row.long ? "long" : "short", lx, row.y);
    }

    ctx.textAlign = "left";
    ctx.fillStyle = textSoft;
    ctx.font = OUT_FONT;
    const yOut = ys[last]!;
    for (let k = 0; k < yOut.length && k < OUTPUT_LABELS.length; k++) ctx.fillText(OUTPUT_LABELS[k]!, outLabelX, yOut[k]!);

    // Memory targets: S and L over their columns, and a group label beside them.
    const memory = yOut.length - OUTPUT_SIZE;
    if (memory > 0) {
      const outX = xs[last]![0]!;
      ctx.font = SMALL_FONT;
      ctx.textAlign = "center";
      if (memoryShort > 0) {
        ctx.fillStyle = style.memText[0]!;
        ctx.fillText("S", outX - MEM_OUT_DX, memoryOutY);
      }
      if (memory > memoryShort) {
        ctx.fillStyle = style.memText[1]!;
        ctx.fillText("L", outX + MEM_OUT_DX, memoryOutY);
      }
      ctx.textAlign = "left";
      ctx.fillStyle = label;
      ctx.font = ROW_FONT;
      let deepest = 0;
      for (let k = OUTPUT_SIZE; k < yOut.length; k++) deepest = Math.max(deepest, yOut[k]!);
      ctx.fillText("memory", outLabelX, (yOut[OUTPUT_SIZE]! + deepest) / 2);
    }
  }

  // Tiny sign key at the bottom-right corner.
  private drawKey(cssW: number, cssH: number): void {
    const ctx = this.ctx;
    const y = cssH - 8;
    const items = [["\u2212", this.style.sign[0]], ["+", this.style.sign[1]]] as const;
    ctx.font = SMALL_FONT;
    ctx.textAlign = "right";
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    let x = cssW - 8;
    for (const [text, color] of items) {
      ctx.fillStyle = this.style.colors.label;
      ctx.fillText(text, x, y);
      const sx = x - ctx.measureText(text).width - 3;
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.moveTo(sx - 9, y);
      ctx.lineTo(sx, y);
      ctx.stroke();
      x = sx - 9 - 8;
    }
  }

  private drawDead(cssW: number, cssH: number): void {
    const ctx = this.ctx;
    ctx.globalAlpha = 1;
    ctx.font = DEAD_FONT;
    ctx.textAlign = "center";
    const tw = ctx.measureText("dead").width;
    ctx.fillStyle = this.style.colors.plate;
    ctx.beginPath();
    ctx.roundRect(cssW / 2 - tw / 2 - 10, cssH / 2 - 14, tw + 20, 28, 8);
    ctx.fill();
    ctx.fillStyle = this.style.colors.textSoft;
    ctx.fillText("dead", cssW / 2, cssH / 2 + 1);
  }
}
