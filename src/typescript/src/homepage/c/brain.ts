import type { Creature } from "../../sim/creature.ts";
import { OUT_THRUST, OUT_TURN, RAY_FEATURES } from "../../sim/sensors.ts";
import { HIT_CREATURE, HIT_FOOD, HIT_NONE } from "../../sim/types.ts";
import { fitCanvas } from "../../ui/canvas.ts";

// The brain of one creature as it runs: its rays on the left, the hidden layers, and the two outputs as a dial and a bar.
// The lines are the real signals (weight times activation of the last think). The inputs of one ray are summed into one node.

export interface BrainLook {
  panel: string;
  text: string;
  dim: string; // idle rings and rays
  plus: string; // pushes a neuron up
  minus: string; // or down
  food: string;
}

export function brainLook(el: Element): BrainLook {
  const style = getComputedStyle(el);
  const read = (name: string): string => style.getPropertyValue(`--pg-${name}`).trim() || "#888";
  return { panel: read("panel"), text: read("panel-text"), dim: read("dim"), plus: read("plus"), minus: read("minus"), food: read("panel-food") };
}

const STEPS = 5; // line strengths, each drawn in one stroke
const QUIET = 0.1; // weaker signals, as a share of the strongest one, are left out
const PEAK_DECAY = 0.97; // keeps the scale from flickering

export class BrainPicture {
  private peak = 0.05;
  private readonly lines: number[][] = Array.from({ length: 2 * STEPS }, () => []);
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
  }

  draw(creature: Creature, c: BrainLook): void {
    const { canvas, ctx, lines } = this;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w < 40 || h < 40) return;
    const dpr = fitCanvas(canvas);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = "round";

    const { brain, rays } = creature;
    const { sizes, weights } = brain;
    const acts = brain.layerActivations();
    const last = sizes.length - 1;
    const n = rays.length;
    const features = RAY_FEATURES + 2; // the engine's ray inputs in a world with other creatures
    const nodes = n + 1; // the rays, then body and memory as one
    const groupOf = (i: number): number => Math.min(n, Math.floor(i / features));

    const top = 8;
    const tall = h - 2 * top;
    const xRay = 74;
    const xOut = w - 54;
    const xOf = (l: number): number => (l === 0 ? xRay : xRay + ((xOut - xRay) * l) / last);
    const yOf = (l: number, i: number): number => {
      if (l === last) return top + tall * (i === OUT_TURN ? 0.27 : 0.75);
      const count = l === 0 ? nodes : sizes[l]!;
      return top + (tall * (i + 0.5)) / count;
    };

    // The signals, sorted into strengths.
    for (const l of lines) l.length = 0;
    const found: number[] = []; // x0, y0, x1, y1, signal
    let most = 0;
    const sum = new Float32Array(nodes);
    for (let l = 0; l < last; l++) {
      const inN = sizes[l]!;
      const outN = l + 1 === last ? 2 : sizes[l + 1]!;
      for (let j = 0; j < outN; j++) {
        const at = j * inN;
        const count = l === 0 ? nodes : inN;
        if (l === 0) {
          sum.fill(0);
          for (let i = 0; i < inN; i++) sum[groupOf(i)]! += weights[0]![at + i]! * acts[0]![i]!;
        }
        for (let i = 0; i < count; i++) {
          const v = l === 0 ? sum[i]! : weights[l]![at + i]! * acts[l]![i]!;
          most = Math.max(most, Math.abs(v));
          found.push(xOf(l), yOf(l, i), xOf(l + 1), yOf(l + 1, j), v);
        }
      }
    }
    this.peak = Math.max(0.05, most, this.peak * PEAK_DECAY);
    for (let k = 0; k < found.length; k += 5) {
      const v = found[k + 4]! / this.peak;
      const size = Math.min(1, Math.abs(v));
      if (size < QUIET) continue;
      lines[(v > 0 ? STEPS : 0) + Math.min(STEPS - 1, Math.floor(size * STEPS))]!.push(found[k]!, found[k + 1]!, found[k + 2]!, found[k + 3]!);
    }
    lines.forEach((list, b) => {
      if (!list.length) return;
      const size = (b % STEPS) / (STEPS - 1);
      ctx.strokeStyle = b >= STEPS ? c.plus : c.minus;
      ctx.globalAlpha = 0.3 + 0.7 * size;
      ctx.lineWidth = 0.7 + 2.6 * size;
      ctx.beginPath();
      for (let k = 0; k < list.length; k += 4) {
        ctx.moveTo(list[k]!, list[k + 1]!);
        ctx.lineTo(list[k + 2]!, list[k + 3]!);
      }
      ctx.stroke();
    });
    ctx.globalAlpha = 1;

    // The creature and its fan of rays, each leading to its node. The first ray is the leftmost one.
    const bodyY = (yOf(0, 0) + yOf(0, n - 1)) / 2;
    const bodyR = 9;
    for (let i = 0; i < n; i++) {
      const ray = rays[i]!;
      const y = yOf(0, i);
      const d = Math.hypot(xRay - 15, y - bodyY);
      const [ux, uy] = [(xRay - 15) / d, (y - bodyY) / d];
      ctx.strokeStyle = c.dim;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(15 + ux * bodyR, bodyY + uy * bodyR);
      ctx.lineTo(xRay, y);
      ctx.stroke();
      const color = ray.kind === HIT_FOOD ? c.food : ray.kind === HIT_NONE ? c.dim : c.text;
      if (ray.kind !== HIT_NONE) { // solid up to the thing it hits
        const far = bodyR + (d - bodyR) * (1 - ray.closeness);
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(15 + ux * bodyR, bodyY + uy * bodyR);
        ctx.lineTo(15 + ux * far, bodyY + uy * far);
        ctx.stroke();
      }
      ctx.fillStyle = ray.kind === HIT_NONE ? c.panel : color;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      if (ray.kind === HIT_CREATURE) ctx.rect(xRay - 4, y - 4, 8, 8);
      else ctx.arc(xRay, y, 4, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
    }
    ctx.fillStyle = c.text;
    ctx.beginPath();
    ctx.arc(15, bodyY, bodyR, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = c.panel;
    ctx.beginPath();
    ctx.arc(15 + bodyR * 0.5, bodyY, 2.4, 0, 2 * Math.PI);
    ctx.fill();
    ctx.strokeStyle = c.dim;
    ctx.lineWidth = 1.2;
    ctx.fillStyle = c.panel;
    ctx.beginPath();
    ctx.arc(xRay, yOf(0, n), 4, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();

    // Neurons: the disc grows with the activation, in the colour of its sign.
    for (let l = 1; l < last; l++) {
      const R = Math.min(6, (0.42 * tall) / sizes[l]!);
      for (let i = 0; i < sizes[l]!; i++) {
        const v = acts[l]![i]!;
        ctx.fillStyle = c.panel;
        ctx.strokeStyle = c.dim;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(xOf(l), yOf(l, i), R, 0, 2 * Math.PI);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = v > 0 ? c.plus : c.minus;
        ctx.beginPath();
        ctx.arc(xOf(l), yOf(l, i), R * Math.sqrt(Math.min(1, Math.abs(v))), 0, 2 * Math.PI);
        ctx.fill();
      }
    }

    // Outputs. Turn is a dial that points where the creature steers, thrust a bar.
    const out = acts[last]!;
    const turn = Math.max(-1, Math.min(1, out[OUT_TURN]!));
    const speed = Math.max(0, Math.min(1, out[OUT_THRUST]!));
    const [tx, ty, ky] = [xOut, yOf(last, OUT_TURN), yOf(last, OUT_THRUST)];
    const R = Math.min(19, 0.16 * tall);
    ctx.fillStyle = c.text;
    ctx.beginPath();
    ctx.arc(tx + R, ty, R, 0, 2 * Math.PI);
    ctx.fill();
    const a = -Math.PI / 2 + turn * 0.75 * Math.PI;
    ctx.strokeStyle = c.panel;
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    ctx.moveTo(tx + R + 0.15 * R * Math.cos(a), ty + 0.15 * R * Math.sin(a));
    ctx.lineTo(tx + R + 0.72 * R * Math.cos(a), ty + 0.72 * R * Math.sin(a));
    ctx.stroke();
    const [barW, barH] = [0.8 * R, 2 * R];
    ctx.fillStyle = c.dim;
    ctx.fillRect(tx + R - barW / 2, ky - R, barW, barH);
    ctx.fillStyle = c.text;
    ctx.fillRect(tx + R - barW / 2, ky + R - barH * speed, barW, barH * speed);
    ctx.font = "600 11px Inter, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillStyle = c.text;
    ctx.fillText("Turn", tx + R, ty + R + 5);
    ctx.fillText("Thrust", tx + R, ky + R + 5);
  }
}
