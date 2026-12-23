import { TICK_SECONDS, WARMUP_TICKS, liveMapScene } from "../../ui/landing/index.ts";
import { MAP_H, MAP_W, rockAt } from "../../ui/landing/liveMap.ts";
import liveMap from "../../ui/landing/live-map.webp";
import { fitCanvas, makeCanvas, context2d } from "../../ui/canvas.ts";
import type { Animated } from "../shared/animate.ts";
import { CLOCK } from "./stage.ts";

// The Live World's own map printed as a halftone: one dot per spot of the real picture, larger where the ground is brighter, in one flat colour per realm.
// The creatures on it come from the shared map scene.

const TICKS_PER_SECOND = 1.5 / TICK_SECONDS;
const DOT = 7; // CSS px between dots
const GAIN = 2.1; // the picture is dark, so its brightness is stretched before it becomes a dot size

// Which realm a colour of the picture belongs to, by its hue.
function realm(r: number, g: number, b: number): string {
  const most = Math.max(r, g, b);
  const chroma = most - Math.min(r, g, b);
  const sector = chroma === 0 ? 0 : most === r ? ((g - b) / chroma + 6) % 6 : most === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
  const hue = 60 * sector;
  const dim = most < 62 || (chroma < 10 && most < 80);
  if (dim) return hue > 165 && hue < 200 && g - r >= 30 && most >= 58 ? "hub" : "waste";
  if (hue < 28) return most > 95 ? "flats" : "waste";
  if (hue < 70) return chroma < 0.36 * most ? "flats" : "steppe";
  if (hue < 118) return "mire";
  if (hue < 165) return "bloom";
  if (hue < 192) return "hub";
  return hue < 250 ? "crags" : "blight";
}

export class LiveTile implements Animated {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly scene = liveMapScene(7);
  private phase = 0;
  private picture: ImageData | null = null; // the map at one pixel per dot cell
  private print: { w: number; h: number; canvas: CanvasImageSource } | null = null; // the halftone at the canvas' size
  private colors: { creature: string; edge: string } | null = null;
  private image: HTMLImageElement | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
  }

  step(n: number): void {
    this.phase += (n * TICKS_PER_SECOND) / CLOCK;
    let ticks = Math.floor(this.phase);
    this.phase -= ticks;
    for (ticks = Math.min(ticks, 4); ticks > 0; ticks--) this.scene.step();
  }

  draw(): void {
    const { canvas, ctx } = this;
    if (!canvas.isConnected || canvas.clientWidth < 60) return;
    if (!this.image) this.load();
    const dpr = fitCanvas(canvas);
    const { width: w, height: h } = canvas;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (this.print?.w !== w || this.print.h !== h) this.print = this.halftone(w, h, dpr);
    if (this.print) ctx.drawImage(this.print.canvas, 0, 0);
    const style = this.colors ? null : getComputedStyle(canvas);
    const c = (this.colors ??= { creature: style!.getPropertyValue("--pg-creature").trim(), edge: style!.getPropertyValue("--pg-ground").trim() });
    const k = w / MAP_W;
    const r = 2.7 * dpr;
    for (const [color, radius] of [[c.edge, r + 1.5 * dpr], [c.creature, r]] as const) {
      ctx.fillStyle = color;
      ctx.beginPath();
      for (const d of this.scene.dots()) {
        ctx.moveTo(d.x * k + radius, d.y * k);
        ctx.arc(d.x * k, d.y * k, radius, 0, 2 * Math.PI);
      }
      ctx.fill();
    }
  }

  private load(): void {
    for (let i = 0; i < WARMUP_TICKS; i++) this.scene.step();
    const image = (this.image = new Image());
    image.src = liveMap;
    image.decode().then(
      () => {
        this.picture = null;
        this.print = null;
        this.draw();
      },
      () => {}, // the creatures still move on the plain tile
    );
  }

  private halftone(w: number, h: number, dpr: number): LiveTile["print"] {
    const { image } = this;
    if (!image?.complete || !image.naturalWidth) return null;
    const cols = Math.round(w / dpr / DOT);
    const rows = Math.round((cols * MAP_H) / MAP_W);
    if (this.picture?.width !== cols) {
      const small = context2d(makeCanvas(cols, rows));
      if (!small) return null;
      small.imageSmoothingQuality = "high";
      small.drawImage(image, 0, 0, cols, rows);
      this.picture = small.getImageData(0, 0, cols, rows);
    }
    const out = makeCanvas(w, h);
    const g = context2d(out);
    if (!out || !g) return null;
    const style = getComputedStyle(this.canvas);
    const { data } = this.picture;
    const cell = w / cols;
    const paths = new Map<string, Path2D>();
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const p = 4 * (j * cols + i);
        const [r, gr, b] = [data[p]!, data[p + 1]!, data[p + 2]!];
        const rock = rockAt(((i + 0.5) / cols) * MAP_W, ((j + 0.5) / rows) * MAP_H);
        const ink = rock ? "rock" : realm(r, gr, b);
        const light = Math.min(1, (GAIN * Math.max(r, gr, b)) / 255);
        const size = rock ? 0.5 : ink === "waste" ? 0.13 : 0.2 + 0.3 * light;
        let path = paths.get(ink);
        if (!path) paths.set(ink, (path = new Path2D()));
        const [x, y] = [(i + 0.5) * cell, (j + 0.5) * cell];
        path.moveTo(x + size * cell, y);
        path.arc(x, y, size * cell, 0, 2 * Math.PI);
      }
    }
    for (const [ink, path] of paths) {
      g.fillStyle = style.getPropertyValue(`--pg-${ink}`).trim() || "#fff";
      g.fill(path);
    }
    return { w, h, canvas: out };
  }
}
