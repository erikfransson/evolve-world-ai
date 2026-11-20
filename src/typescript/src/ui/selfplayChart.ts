import { fitCanvas, graphFont } from "./canvas.ts";
import { LABEL, OTHER } from "./palette.ts";
import { HELD_COLOR, niceTicks, smooth, thin, tickLabel } from "./rewardGraph.ts";

// Line charts of the Self-play tab: one measure over rounds, as its training curve (faint raw values under a bold trend) and, where the
// held-out check measures the same thing, its checks as green dots joined by a line, with the start creature's value as a dashed baseline.

interface Point {
  iter: number;
  v: number;
}

export interface CurveData {
  train: readonly Point[]; // iter: the round
  held: readonly Point[]; // the held-out checks, round 0 is the start
  floor?: number; // the lowest the y axis may start at, for measures that cannot be negative
}

const GRID = "rgba(143, 174, 159, 0.15)";
const PANEL = "rgba(3, 12, 9, 0.35)";
const BASE = "rgba(230, 244, 234, 0.55)";
const TREND_MAX = 60; // trailing average window, in rounds
const DOTS_MAX = 60; // more checks than this are drawn as a line only

export function drawChart(ctx: CanvasRenderingContext2D, d: CurveData, cssW: number, cssH: number): void {
  ctx.clearRect(0, 0, cssW, cssH);
  const font = graphFont();
  const fontPx = parseFloat(font);
  ctx.font = font;
  const left = 44, right = 10, top = 8, bottom = fontPx + 12;
  const x0 = left, w = cssW - left - right, h = cssH - top - bottom;
  if (w <= 40 || h <= 30) return;
  const trend = smooth(d.train, TREND_MAX);
  const last = Math.max(1, d.train.length ? d.train[d.train.length - 1]!.iter : 1, d.held.length ? d.held[d.held.length - 1]!.iter : 1);
  let lo = Infinity, hi = -Infinity;
  for (const p of [...d.train, ...d.held]) if (Number.isFinite(p.v)) (lo = Math.min(lo, p.v)), (hi = Math.max(hi, p.v));
  if (lo > hi) [lo, hi] = [0, 1];
  if (d.floor !== undefined) lo = Math.max(d.floor, lo - (hi - lo) * 0.05);
  const yt = niceTicks(lo, hi, Math.max(3, Math.min(6, Math.floor(h / 36))));
  const xt = niceTicks(0, last, Math.max(3, Math.min(6, Math.floor(w / 60))) + 1);
  const px = (i: number): number => x0 + (i / last) * w;
  const py = (v: number): number => top + h - ((v - yt.lo) / (yt.hi - yt.lo)) * h;

  ctx.fillStyle = PANEL;
  ctx.fillRect(x0, top, w, h);
  ctx.lineWidth = 1;
  ctx.strokeStyle = GRID;
  ctx.beginPath();
  for (const v of yt.ticks) (ctx.moveTo(x0, py(v)), ctx.lineTo(x0 + w, py(v)));
  ctx.stroke();
  ctx.fillStyle = LABEL;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (const v of yt.ticks) ctx.fillText(tickLabel(v, yt.step), x0 - 5, py(v));
  ctx.textBaseline = "top";
  for (const t of xt.ticks) {
    if (t > last) continue;
    ctx.textAlign = t === 0 ? "left" : "center";
    ctx.fillText(tickLabel(t, xt.step), px(t), top + h + 4);
  }

  const path = (pts: readonly Point[]): void => {
    ctx.beginPath();
    pts.forEach((p, k) => (k === 0 ? ctx.moveTo(px(p.iter), py(p.v)) : ctx.lineTo(px(p.iter), py(p.v))));
    if (pts.length === 1) ctx.lineTo(px(pts[0]!.iter) + 1, py(pts[0]!.v));
  };
  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, top, w, h);
  ctx.clip();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  const maxPts = Math.max(2, Math.floor(w));
  if (d.held.length) {
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = BASE;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(x0, py(d.held[0]!.v));
    ctx.lineTo(x0 + w, py(d.held[0]!.v));
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.globalAlpha = 0.35;
  ctx.strokeStyle = OTHER;
  ctx.lineWidth = 1;
  path(thin(d.train, maxPts));
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.lineWidth = 2;
  path(thin(trend, maxPts));
  ctx.stroke();
  if (d.held.length) {
    ctx.strokeStyle = HELD_COLOR;
    ctx.lineWidth = 2;
    path(d.held);
    ctx.stroke();
    if (d.held.length <= DOTS_MAX) {
      ctx.fillStyle = HELD_COLOR;
      for (const p of d.held) (ctx.beginPath(), ctx.arc(px(p.iter), py(p.v), 3, 0, 2 * Math.PI), ctx.fill());
    }
  }
  ctx.restore();
}

// A canvas that redraws on the next frame after setData or a resize.
export class Chart {
  private data: CurveData = { train: [], held: [] };
  private pending = false;
  private readonly canvas: HTMLCanvasElement;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    new ResizeObserver(() => this.invalidate()).observe(canvas);
  }

  setData(d: CurveData): void {
    this.data = d;
    this.invalidate();
  }

  private invalidate(): void {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      const ctx = this.canvas.getContext("2d");
      if (!ctx) return;
      const dpr = fitCanvas(this.canvas);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawChart(ctx, this.data, this.canvas.clientWidth, this.canvas.clientHeight);
    });
  }
}
