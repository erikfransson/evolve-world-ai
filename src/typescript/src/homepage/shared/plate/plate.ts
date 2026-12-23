import { HIT_CREATURE, HIT_FOOD, HIT_NONE, HIT_POISON, HIT_WALL } from "../../../sim/types.ts";
import { clamp } from "../../../sim/mathUtil.ts";
import { fitCanvas } from "../../../ui/canvas.ts";
import { themeColors } from "../../../ui/themeColors.ts";
import { Life, SIDE } from "./life.ts";
import { realmOf } from "./realms.ts";
import { growRoots } from "./roots.ts";
import type { Roots } from "./roots.ts";

// A specimen plate: the creature sits on a line. Above it, the world as the creature meets it, turned so that ahead is up, with its rays to scale.
// Below it, its brain as roots. Asleep, the plate is a still drawing of the body and the strongest connections. Awake, the creature lives in its small world.
export const TICKS_PER_STEP = 3; // drawing ticks per step of the engine, which runs at 30 steps a second: the positions between two steps are blended

// Where the drawing stands on its canvas, in CSS pixels.
export interface Setting {
  x: number; // the body's middle
  y: number; // the line
  scale: number; // pixels per world unit
  rootsW: number;
  rootsH: number;
  line: readonly [number, number]; // the line's ends
}

const TURN_EASE = 0.055; // share of the turn the view makes up per drawing tick, so the fan leans into a turn before the world follows
const WAKE_TICKS = 50;
const FIRE_EASE = 0.12; // smooths the connections' strength over time
const LEVELS = 6; // opacity steps of the connections, one stroke each
const BEYOND = 1.3; // the world fades out between sight and this many times sight
const INPUT_DROP = 0.17; // from the line to the row of inputs, share of the roots' height
const LAYER_GAP = [0, 0.45, 0.37, 0.3, 0.24, 0.195]; // between two rows, by the number of rows below the inputs: deeper brains reach deeper

const angleTo = (from: number, to: number): number => Math.atan2(Math.sin(to - from), Math.cos(to - from));
const smooth = (t: number): number => t * t * (3 - 2 * t);

// The two inks and the paper, read from the stylesheet once.
interface Inks { paper: string; text: string; soft: string; l: string; c: string }
let inks: Inks | null = null;
function readInks(el: Element): Inks {
  if (!inks) {
    const s = getComputedStyle(el);
    const v = (name: string, or: string): string => s.getPropertyValue(name).trim() || or;
    inks = { paper: v("--paper", "#fff"), text: v("--ink", "#111"), soft: v("--ink-soft", "#555"), l: v("--spot-l", "0.5"), c: v("--spot-c", "0.13") };
  }
  return inks;
}
const spot = (i: Inks, hue: number): string => `oklch(${i.l} ${i.c} ${hue})`;

export class Plate {
  readonly canvas: HTMLCanvasElement;
  readonly life: Life;
  awake = false;
  private readonly roots: Roots;
  private readonly fire: Float32Array; // smoothed signal of each connection
  private readonly level: Int8Array;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly place: (w: number, h: number) => Setting;
  private readonly labels: boolean;
  private wake = 0; // 0 asleep to 1 awake
  private sub = 0; // drawing ticks since the last engine step
  private view: number; // the heading that is up
  private grown: number; // 0 to 1, the drawing's growth when the page opens
  private readonly before = new Map<number, { x: number; y: number; h: number }>(); // poses one step ago

  constructor(canvas: HTMLCanvasElement, life: Life, place: (w: number, h: number) => Setting, options: { labels?: boolean; grow?: boolean } = {}) {
    this.canvas = canvas;
    this.life = life;
    this.place = place;
    this.labels = options.labels ?? false;
    this.grown = options.grow ? 0 : 1;
    this.ctx = canvas.getContext("2d")!;
    this.roots = growRoots(life);
    this.fire = new Float32Array(this.roots.weight.length);
    this.level = new Int8Array(this.roots.weight.length);
    this.remember();
    this.view = life.subject.creature.state.heading;
  }

  // Nothing left to move: asleep and faded out.
  get still(): boolean {
    return !this.awake && this.wake === 0 && this.grown === 1;
  }

  step(ticks: number): void {
    for (let i = 0; i < ticks; i++) {
      this.wake = clamp(this.wake + (this.awake ? 1 : -1) / WAKE_TICKS, 0, 1);
      this.grown = Math.min(1, this.grown + 1 / 110);
      if (this.wake === 0) continue;
      if (++this.sub >= TICKS_PER_STEP) {
        this.sub = 0;
        this.remember();
        this.life.step();
      }
      this.view += TURN_EASE * angleTo(this.view, this.pose(this.life.subject.id, this.life.subject.creature.state).h);
      this.signal(FIRE_EASE);
    }
  }

  // Lives ahead without drawing, so that a still picture is taken mid-life.
  preview(steps: number): void {
    for (let i = 0; i < steps; i++) this.life.step();
    this.remember();
    this.view = this.life.subject.creature.state.heading;
    this.wake = 1;
    this.signal(1);
  }

  private remember(): void {
    this.before.clear();
    for (const m of this.life.eco.members) this.before.set(m.id, { x: m.creature.state.x, y: m.creature.state.y, h: m.creature.state.heading });
  }

  private pose(id: number, s: { x: number; y: number; heading: number }): { x: number; y: number; h: number } {
    const b = this.before.get(id);
    const t = this.sub / TICKS_PER_STEP;
    return b ? { x: b.x + (s.x - b.x) * t, y: b.y + (s.y - b.y) * t, h: b.h + angleTo(b.h, s.heading) * t } : { x: s.x, y: s.y, h: s.heading };
  }

  private signal(ease: number): void {
    const acts = this.life.subject.creature.brain.layerActivations();
    const { layer, from, weight } = this.roots;
    for (let k = 0; k < weight.length; k++) this.fire[k]! += ease * (weight[k]! * acts[layer[k]!]![from[k]!]! - this.fire[k]!);
  }

  // dpr: canvas pixels per CSS pixel. A page that sizes its canvases itself passes its own.
  draw(dpr = fitCanvas(this.canvas)): void {
    const { canvas, ctx } = this;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w <= 0 || h <= 0) return;
    const at = this.place(w, h);
    const ink = readInks(canvas);
    const own = spot(ink, realmOf(this.life.founder.id)?.ink ?? 145);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = "round";
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, at.y);
    ctx.clip();
    this.drawSight(at, ink, own);
    ctx.restore();
    this.drawRoots(at, ink, own);
    this.drawBody(at, ink, own);
    ctx.globalAlpha = 1;
  }

  // The world within sight, and the rays.
  private drawSight(at: Setting, ink: Inks, own: string): void {
    const { ctx, life } = this;
    const { eco, subject } = life;
    const { world } = eco;
    const c = subject.creature;
    const wake = smooth(this.wake);
    const sight = c.plan.rayLength;
    const grow = smooth(clamp(this.grown * 1.6, 0, 1));
    const me = this.pose(subject.id, c.state);
    const theme = themeColors();
    const r = eco.config.creature.radius * at.scale;
    // World to canvas: the heading in view points up.
    const cos = Math.cos(-Math.PI / 2 - this.view) * at.scale;
    const sin = Math.sin(-Math.PI / 2 - this.view) * at.scale;
    const sx = (x: number, y: number): number => at.x + (x - me.x) * cos - (y - me.y) * sin;
    const sy = (x: number, y: number): number => at.y + (x - me.x) * sin + (y - me.y) * cos;
    const near = (x: number, y: number): number => clamp((BEYOND - Math.hypot(x - me.x, y - me.y) / sight) / (BEYOND - 1), 0, 1);

    // The reach of sight.
    ctx.strokeStyle = ink.text;
    ctx.lineWidth = 0.8;
    ctx.globalAlpha = 0.34 * grow;
    ctx.setLineDash([1, 5]);
    ctx.beginPath();
    ctx.arc(at.x, at.y, sight * at.scale * grow, Math.PI, 2 * Math.PI);
    ctx.stroke();
    ctx.setLineDash([]);

    if (wake > 0) {
      // The walls, as far as sight goes.
      ctx.save();
      ctx.beginPath();
      ctx.arc(at.x, at.y, sight * at.scale, 0, 2 * Math.PI);
      ctx.clip();
      ctx.globalAlpha = 0.8 * wake;
      ctx.strokeStyle = ink.text;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (const [x, y] of [[0, 0], [SIDE, 0], [SIDE, SIDE], [0, SIDE]] as const) ctx.lineTo(sx(x, y), sy(x, y));
      ctx.closePath();
      ctx.stroke();
      ctx.restore();

      const itemR = eco.config.world.itemRadius * at.scale;
      for (const kind of [HIT_FOOD, HIT_POISON]) {
        ctx.fillStyle = ctx.strokeStyle = kind === HIT_FOOD ? theme.food : theme.poison;
        ctx.lineWidth = 1.3;
        for (let i = 0; i < world.count; i++) {
          if (world.kinds[i] !== kind) continue;
          const x = world.xs[i]!;
          const y = world.ys[i]!;
          const a = near(x, y);
          if (a <= 0) continue;
          ctx.globalAlpha = a * wake;
          ctx.beginPath();
          ctx.arc(sx(x, y), sy(x, y), itemR, 0, 2 * Math.PI);
          if (kind === HIT_FOOD) ctx.fill();
          else ctx.stroke(); // told apart by shape too
        }
      }
      for (const m of eco.members) {
        if (m === subject) continue;
        const p = this.pose(m.id, m.creature.state);
        const a = near(p.x, p.y);
        if (a <= 0) continue;
        const x = sx(p.x, p.y);
        const y = sy(p.x, p.y);
        const dir = p.h - this.view - Math.PI / 2;
        ctx.globalAlpha = a * wake;
        ctx.strokeStyle = spot(ink, realmOf(life.nameOf(m.id))?.ink ?? 145);
        ctx.fillStyle = ink.paper;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, 2 * Math.PI);
        ctx.fill();
        ctx.moveTo(x + Math.cos(dir) * r * 0.3, y + Math.sin(dir) * r * 0.3);
        ctx.lineTo(x + Math.cos(dir) * r * 1.5, y + Math.sin(dir) * r * 1.5);
        ctx.stroke();
      }
    }

    const lean = angleTo(this.view, me.h) - Math.PI / 2;
    c.rays.forEach((ray, k) => {
      const a = lean + c.rayOffsets[k]!;
      const seen = ray.kind === HIT_NONE ? 0 : wake;
      const length = (sight * (1 - (ray.kind === HIT_NONE ? 0 : ray.closeness) * wake) * grow) * at.scale;
      const x = at.x + Math.cos(a) * Math.max(r, length);
      const y = at.y + Math.sin(a) * Math.max(r, length);
      ctx.strokeStyle = ctx.fillStyle = seen < 0.5 ? own : this.hitInk(ray.kind, ink, own);
      ctx.globalAlpha = (seen > 0 ? 0.95 : 0.62) * grow;
      ctx.lineWidth = seen > 0 && ray.kind !== HIT_WALL ? 1.6 : 1;
      ctx.beginPath();
      ctx.moveTo(at.x + Math.cos(a) * r, at.y + Math.sin(a) * r);
      ctx.lineTo(x, y);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, seen > 0 ? 2.6 : 1.7, 0, 2 * Math.PI);
      ctx.fill();
    });
  }

  private hitInk(kind: number, ink: Inks, own: string): string {
    const t = themeColors();
    return kind === HIT_FOOD ? t.food : kind === HIT_POISON ? t.poison : kind === HIT_CREATURE ? own : ink.soft;
  }

  private drawBody(at: Setting, ink: Inks, own: string): void {
    const { ctx, life } = this;
    const s = life.subject.creature.state;
    const r = life.eco.config.creature.radius * at.scale;
    const dir = angleTo(this.view, this.pose(life.subject.id, s).h) - Math.PI / 2;
    ctx.globalAlpha = 0.55;
    ctx.strokeStyle = ink.text;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(at.line[0], at.y);
    ctx.lineTo(at.line[1], at.y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = ink.paper;
    ctx.beginPath();
    ctx.arc(at.x, at.y, r + 3, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = own;
    ctx.beginPath();
    ctx.arc(at.x, at.y, r, 0, 2 * Math.PI);
    ctx.fill();
    ctx.strokeStyle = ink.paper;
    ctx.lineWidth = Math.max(1.6, r * 0.16);
    ctx.beginPath();
    ctx.moveTo(at.x + Math.cos(dir) * r * 0.15, at.y + Math.sin(dir) * r * 0.15);
    ctx.lineTo(at.x + Math.cos(dir) * r * 0.72, at.y + Math.sin(dir) * r * 0.72);
    ctx.stroke();
  }

  private drawRoots(at: Setting, ink: Inks, own: string): void {
    const { ctx, roots, fire, level } = this;
    const c = this.life.subject.creature;
    const acts = c.brain.layerActivations();
    const wake = smooth(this.wake);
    const layers = roots.xs.length - 1;
    const r = this.life.eco.config.creature.radius * at.scale;
    const y0 = at.y + Math.max(r + 14, INPUT_DROP * at.rootsH);
    const gap = LAYER_GAP[Math.min(layers, LAYER_GAP.length - 1)]! * (at.rootsH - (y0 - at.y) - (this.labels ? 26 : 18));
    const X = (l: number, i: number): number => at.x + roots.xs[l]![i]! * at.rootsW;
    const Y = (l: number): number => y0 + l * gap;
    const shown = (l: number): number => smooth(clamp(this.grown * (layers + 2) - 1.5 - l, 0, 1)); // rows appear from the top down

    // From the body to the inputs of each ray.
    c.rays.forEach((ray, k) => {
      const hit = ray.kind !== HIT_NONE && wake > 0.5;
      ctx.strokeStyle = hit ? this.hitInk(ray.kind, ink, own) : own;
      ctx.globalAlpha = (hit ? 0.95 : 0.4) * shown(-1);
      ctx.lineWidth = hit ? 1.5 : 0.9;
      const x = at.x + roots.rayX[k]! * at.rootsW;
      ctx.beginPath();
      const side = clamp((x - at.x) / (0.5 * at.rootsW), -1, 1);
      const x0 = at.x + side * r * 0.85;
      const from = at.y + r * Math.sqrt(1 - (side * 0.85) ** 2);
      ctx.moveTo(x0, from);
      ctx.bezierCurveTo(x0 + side * r, from + (y0 - from) * 0.55, x, from + (y0 - from) * 0.3, x, y0 - 4);
      ctx.stroke();
    });

    // Connections: by weight in the still drawing, by the signal they carry while awake.
    const { layer, from, to, weight, rel } = roots;
    const peaks = new Float32Array(layers).fill(0.05);
    for (let k = 0; k < fire.length; k++) peaks[layer[k]!] = Math.max(peaks[layer[k]!]!, Math.abs(fire[k]!));
    for (let k = 0; k < fire.length; k++) {
      const strength = (1 - wake) * 0.62 * rel[k]! + wake * (0.1 * rel[k]! + 0.95 * Math.abs(fire[k]!) / peaks[layer[k]!]!);
      const positive = wake > 0.5 ? fire[k]! >= 0 : weight[k]! >= 0;
      level[k] = (1 + clamp(Math.floor(strength * LEVELS), 0, LEVELS - 1)) * (positive ? 1 : -1);
    }
    for (let l = 0; l < layers; l++) {
      const on = shown(l);
      if (on === 0) continue;
      const mid = (Y(l) + Y(l + 1)) / 2;
      for (let b = 1; b <= LEVELS; b++) {
        for (const sign of [-1, 1]) {
          ctx.strokeStyle = sign > 0 ? own : ink.text;
          ctx.globalAlpha = on * (0.07 + 0.9 * (b / LEVELS) ** 1.5);
          ctx.lineWidth = 0.6 + 1.1 * (b / LEVELS);
          ctx.beginPath();
          for (let k = 0; k < level.length; k++) {
            if (layer[k] !== l || level[k] !== b * sign) continue;
            const xa = X(l, from[k]!);
            const xb = X(l + 1, to[k]!);
            ctx.moveTo(xa, Y(l));
            ctx.bezierCurveTo(xa, mid, xb, mid, xb, Y(l + 1));
          }
          ctx.stroke();
        }
      }
    }

    // Neurons.
    const small = clamp(at.rootsW / 420, 0.75, 1.5);
    for (let l = 0; l <= layers; l++) {
      const on = shown(l - 1);
      const xs = roots.xs[l]!;
      for (let i = 0; i < xs.length; i++) {
        const target = l === layers && i > 1; // a memory target
        const dot = small * (l === 0 ? 1.1 : l === layers && !target ? 4.6 : target ? 2.2 : 2.6);
        const a = Math.min(1, Math.abs(acts[l]![i]!)) * wake;
        ctx.beginPath();
        ctx.arc(X(l, i), Y(l), l === 0 ? dot * (1 + 0.9 * a) : dot, 0, 2 * Math.PI);
        if (l === 0) {
          ctx.globalAlpha = on * (0.4 + 0.6 * a);
          ctx.fillStyle = a > 0.2 ? own : ink.text;
          ctx.fill();
          continue;
        }
        ctx.globalAlpha = on;
        ctx.fillStyle = ink.paper;
        ctx.fill();
        ctx.globalAlpha = on * (0.2 * (1 - wake) + a);
        ctx.fillStyle = acts[l]![i]! >= 0 ? own : ink.text;
        ctx.fill();
        ctx.globalAlpha = on;
        ctx.strokeStyle = own;
        ctx.lineWidth = 1.1;
        ctx.stroke();
      }
    }
    if (!this.labels) return;
    ctx.globalAlpha = shown(layers - 1);
    ctx.fillStyle = ink.soft;
    ctx.font = `500 11px Inter, system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const y = Y(layers) + 11;
    ctx.fillText("turn", X(layers, 0), y);
    ctx.fillText("thrust", X(layers, 1), y);
    const lastX = roots.xs[layers]!;
    if (lastX.length > 2) ctx.fillText("memory", at.x + ((lastX[2]! + lastX[lastX.length - 1]!) / 2) * at.rootsW, y);
  }
}
