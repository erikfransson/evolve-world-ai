import { fitCanvas } from "../../ui/canvas.ts";
import type { Animated } from "../shared/animate.ts";
import { look, paintRoom } from "./paint.ts";
import type { Look, PaintOptions } from "./paint.ts";
import { Room } from "./room.ts";
import type { RoomOptions } from "./room.ts";
import { cornerWalls, maskWall, rectWall } from "./walls.ts";
import type { Disc } from "./walls.ts";

// A room on a canvas, with the page elements lying over the canvas as its walls.

export const CLOCK = 600; // steps per second asked of animate(): fine enough to place a creature between two ticks
const TICKS_PER_SECOND = 42; // the engine's second has 30, so the page runs a little faster than real time
const MAX_TICKS = 4; // per frame; a slow device falls behind instead of piling up work
const WARMUP = 60; // ticks before the first picture
const LANE = 45; // world units, a creature is 24 wide
const LETTER_CELL = 4; // CSS px per mask pixel of a letter

export interface StageOptions {
  scale: (cssWidth: number) => number; // CSS px per world unit, a creature is 24 units wide
  room: (area: number) => Omit<RoomOptions, "width" | "height" | "walls">; // for a canvas of this many square CSS px
  walls: readonly HTMLElement[];
  corner?: number; // CSS radius of the canvas' own corners
  rays: PaintOptions["rays"];
  onTicks?: (room: Room) => void; // after a frame's ticks
  over?: (ctx: CanvasRenderingContext2D, room: Room, look: Look, between: number, px: number) => void; // drawn under the creatures
}

export class Stage implements Animated {
  readonly canvas: HTMLCanvasElement;
  room: Room | null = null; // made at the first draw, so a tile nobody scrolls to costs nothing
  scale = 1;
  still = false; // set by the page under reduced motion
  private readonly ctx: CanvasRenderingContext2D;
  private readonly o: StageOptions;
  private look: Look | null = null;
  private phase = 0; // CLOCK steps since the last tick
  private width = 0; // CSS size the room was built for
  private height = 0;

  constructor(canvas: HTMLCanvasElement, o: StageOptions) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
    this.o = o;
  }

  step(n: number): void {
    if (!this.room) return;
    const every = CLOCK / TICKS_PER_SECOND;
    this.phase += n;
    let ticks = Math.floor(this.phase / every);
    this.phase -= ticks * every;
    ticks = Math.min(ticks, MAX_TICKS);
    for (let i = 0; i < ticks; i++) this.room.step();
    if (ticks > 0) this.o.onTicks?.(this.room);
  }

  // A new room in the same place.
  restart(): void {
    this.room = null;
    this.width = 0;
  }

  // Rebuilds the walls when the canvas or a wall element has changed its place (force), and always after a resize.
  layout(force = false): void {
    const { canvas, o } = this;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w < 60 || h < 60 || (!force && w === this.width && h === this.height)) return;
    this.width = w;
    this.height = h;
    const k = (this.scale = o.scale(w));
    const walls = this.walls(w, h);
    if (this.room) this.room.resize(w / k, h / k, walls);
    else {
      this.room = new Room({ ...o.room(w * h), width: w / k, height: h / k, walls });
      for (let i = 0; i < WARMUP; i++) this.room.step();
      this.room.bumps.length = 0;
      o.onTicks?.(this.room);
    }
  }

  draw(): void {
    if (!this.canvas.isConnected) return;
    this.layout();
    const { room, ctx, canvas, scale } = this;
    if (!room) return;
    const dpr = fitCanvas(canvas);
    const c = (this.look ??= look(canvas));
    const between = this.still ? 1 : Math.min(1, (this.phase * TICKS_PER_SECOND) / CLOCK);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
    this.o.over?.(ctx, room, c, between, 1 / scale);
    paintRoom(ctx, room, c, { between, px: 1 / scale, still: this.still, rays: this.o.rays });
  }

  // The place of an element on the canvas, in world units.
  boxOf(el: Element): { x: number; y: number; w: number; h: number } {
    const a = this.canvas.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    const k = this.scale;
    return { x: (b.left - a.left) / k, y: (b.top - a.top) / k, w: b.width / k, h: b.height / k };
  }

  private walls(w: number, h: number): Disc[] {
    const { o, scale: k } = this;
    const out: Disc[] = o.corner ? cornerWalls(-1, w / k, h / k, o.corner / k) : [];
    o.walls.forEach((el, owner) => {
      const box = this.boxOf(el);
      if (box.w <= 0 || box.h <= 0) return;
      if (el.dataset.letter) out.push(...letterWall(owner, el, box, k));
      else {
        // A gap to the room's edge that a creature could squeeze into but hardly turn in is closed.
        const x0 = box.x < LANE ? 0 : box.x;
        const y0 = box.y < LANE ? 0 : box.y;
        const x1 = w / k - box.x - box.w < LANE ? w / k : box.x + box.w;
        const y1 = h / k - box.y - box.h < LANE ? h / k : box.y + box.h;
        out.push(...rectWall(owner, x0, y0, x1 - x0, y1 - y0, (parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0) / k));
      }
    });
    return out;
  }
}

let scratch: CanvasRenderingContext2D | null = null;

// The shape of a one-letter element as the browser draws it.
function letterWall(owner: number, el: HTMLElement, box: { x: number; y: number; w: number; h: number }, scale: number): Disc[] {
  const cell = LETTER_CELL;
  const w = Math.ceil((box.w * scale) / cell) + 2;
  const h = Math.ceil((box.h * scale) / cell) + 2;
  scratch ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const g = scratch;
  if (!g || w * h > 40_000) return [];
  g.canvas.width = w;
  g.canvas.height = h;
  const style = getComputedStyle(el);
  const size = parseFloat(style.fontSize) / cell;
  g.font = `${style.fontWeight} ${size}px ${style.fontFamily}`;
  const m = g.measureText("x");
  const ascent = m.fontBoundingBoxAscent;
  const baseline = (h - 2 - (ascent + m.fontBoundingBoxDescent)) / 2 + ascent; // the line box centres the font's own box
  g.fillText(el.dataset.letter!, 1, 1 + baseline);
  const data = g.getImageData(0, 0, w, h).data;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) mask[i] = data[4 * i + 3]! > 110 ? 1 : 0;
  return maskWall(owner, mask, w, h, box.x - cell / scale, box.y - cell / scale, cell / scale);
}
