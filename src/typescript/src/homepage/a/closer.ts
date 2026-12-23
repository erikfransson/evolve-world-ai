import { HIT_CREATURE, HIT_FOOD, HIT_NONE, HIT_POISON, HIT_WALL } from "../../sim/types.ts";
import type { EcoCreature } from "../../sim/ecosystem.ts";
import { makeCanvas, context2d } from "../../ui/canvas.ts";
import { themeColors } from "../../ui/themeColors.ts";
import { createRng } from "../../sim/rng.ts";
import type { Ground } from "./ground.ts";
import { WORLD_H, WORLD_W } from "./life.ts";
import type { Life, Pose } from "./life.ts";
import type { Layer } from "./loop.ts";

// The two views into the small world of life.ts: the crowd in one realm, and one creature with everything within its sight.
// The ground is a piece of the Live map (the Steppe), enlarged: far past its own detail, so it is painted again in small patches of its colours, with grass on top.
const CROP = { x: 0.095, y: 0.345, w: 0.157, h: 0.157 }; // of the map picture
const PATCHES = 9000;
const BLADES = 9000;
const PAPER = "#5b5227";

export class Meadow {
  private made: { from: unknown; canvas: OffscreenCanvas | HTMLCanvasElement } | null = null;
  private readonly ground: Ground;
  private readonly scale: number; // px per world unit

  constructor(ground: Ground, scale: number) {
    this.ground = ground;
    this.scale = scale;
  }

  // Draws the world's ground; the context is in world units.
  draw(ctx: CanvasRenderingContext2D): void {
    const from = this.ground.get();
    if (from && this.made?.from !== from) {
      const canvas = this.make(from);
      if (canvas) this.made = { from, canvas };
    }
    if (from && this.made) ctx.drawImage(this.made.canvas, 0, 0, WORLD_W, WORLD_H);
    else {
      ctx.fillStyle = PAPER;
      ctx.fillRect(0, 0, WORLD_W, WORLD_H);
    }
  }

  private make(from: OffscreenCanvas | HTMLCanvasElement): OffscreenCanvas | HTMLCanvasElement | null {
    const canvas = makeCanvas(WORLD_W * this.scale, WORLD_H * this.scale);
    const g = context2d(canvas);
    if (!canvas || !g) return null;
    const { width: w, height: h } = from;
    g.imageSmoothingQuality = "high";
    g.drawImage(from, CROP.x * w, CROP.y * h, CROP.w * w, CROP.h * h, 0, 0, canvas.width, canvas.height);
    const cols = 160;
    const rows = 100;
    const small = context2d(makeCanvas(cols, rows));
    if (!small) return canvas;
    small.drawImage(from, CROP.x * w, CROP.y * h, CROP.w * w, CROP.h * h, 0, 0, cols, rows);
    const px = small.getImageData(0, 0, cols, rows).data;
    const rng = createRng(3);
    g.scale(this.scale, this.scale);
    for (let i = 0; i < PATCHES; i++) {
      const x = rng.range(0, WORLD_W);
      const y = rng.range(0, WORLD_H);
      const at = 4 * (Math.floor((y / WORLD_H) * rows) * cols + Math.floor((x / WORLD_W) * cols));
      const lift = rng.range(0.82, 1.12);
      const size = rng.range(5, 22);
      g.fillStyle = `rgba(${px[at]! * lift}, ${px[at + 1]! * lift}, ${px[at + 2]! * lift}, 0.42)`;
      g.beginPath();
      g.ellipse(x, y, size, size * rng.range(0.4, 0.9), rng.range(-0.6, 0.6), 0, 2 * Math.PI);
      g.fill();
    }
    g.lineCap = "round";
    g.lineWidth = 1.1;
    for (const style of ["rgba(8, 12, 3, 0.34)", "rgba(255, 238, 160, 0.16)"]) {
      g.strokeStyle = style;
      g.beginPath();
      for (let i = 0; i < BLADES; i++) {
        const x = rng.range(0, WORLD_W);
        const y = rng.range(0, WORLD_H);
        if (Math.sin(x / 90) + Math.cos(y / 70 + x / 210) < rng.range(-1.8, 1.8)) continue; // thicker in some places
        g.moveTo(x, y);
        g.lineTo(x + rng.range(-3, 3), y - rng.range(3, 7.5));
      }
      g.stroke();
    }
    return canvas;
  }
}

const RAY = (kind: number, c: ReturnType<typeof themeColors>): string => (kind === HIT_FOOD ? c.food : kind === HIT_POISON ? c.poison : kind === HIT_WALL ? c.gold : kind === HIT_CREATURE ? c.train : c.label);

function items(ctx: CanvasRenderingContext2D, life: Life, grow: number): void {
  const { world, config } = life.eco;
  const r = config.world.itemRadius * grow;
  const c = themeColors();
  for (const [kind, fill] of [[HIT_FOOD, c.food], [HIT_POISON, c.poison]] as const) {
    ctx.beginPath();
    for (let i = 0; i < world.count; i++) {
      if (world.kinds[i] !== kind) continue;
      const x = world.xs[i]!;
      const y = world.ys[i]!;
      ctx.moveTo(x + r, y);
      ctx.arc(x, y, r, 0, 2 * Math.PI);
    }
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(8, 20, 8, 0.6)";
    ctx.stroke();
  }
}

// A creature as on the other pages: filled up to its energy, with a nose. full: the energy at which it is full.
function body(ctx: CanvasRenderingContext2D, m: EcoCreature, p: Pose, r: number): void {
  const e = Math.min(1, Math.max(0, m.creature.state.energy / Math.max(1, m.birth.energy)));
  ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
  ctx.beginPath();
  ctx.arc(p.x + r * 0.28, p.y + r * 0.4, r * 1.04, 0, 2 * Math.PI);
  ctx.fill();
  const top = Math.asin(1 - 2 * e); // where the level meets the outline
  ctx.fillStyle = "#0d1714";
  ctx.beginPath();
  ctx.arc(p.x, p.y, r, 0, 2 * Math.PI);
  ctx.fill();
  ctx.fillStyle = `hsl(${m.hue}, 82%, 62%)`;
  ctx.beginPath();
  ctx.arc(p.x, p.y, r, top, Math.PI - top);
  ctx.fill();
  const edge = `hsl(${m.hue}, 90%, 86%)`;
  ctx.strokeStyle = edge;
  ctx.lineWidth = r * 0.15;
  ctx.beginPath();
  ctx.arc(p.x, p.y, r, 0, 2 * Math.PI);
  ctx.stroke();
  const cos = Math.cos(p.heading);
  const sin = Math.sin(p.heading);
  ctx.fillStyle = edge;
  ctx.beginPath();
  ctx.moveTo(p.x + cos * r * 1.62, p.y + sin * r * 1.62);
  ctx.lineTo(p.x + cos * r * 1.14 - sin * r * 0.34, p.y + sin * r * 1.14 + cos * r * 0.34);
  ctx.lineTo(p.x + cos * r * 1.14 + sin * r * 0.34, p.y + sin * r * 1.14 - cos * r * 0.34);
  ctx.fill();
}

function rays(ctx: CanvasRenderingContext2D, m: EcoCreature, p: Pose, width: number, alpha: number): void {
  const c = themeColors();
  const { rayLength } = m.creature.plan;
  const r = 12;
  m.creature.rays.forEach((ray, i) => {
    const a = p.heading + m.creature.rayOffsets[i]!;
    const d = Math.max(r, ray.kind === HIT_NONE ? rayLength : rayLength * (1 - ray.closeness));
    ctx.strokeStyle = ctx.fillStyle = RAY(ray.kind, c);
    ctx.globalAlpha = ray.kind === HIT_NONE ? alpha * 0.5 : alpha;
    ctx.lineWidth = ray.kind === HIT_NONE ? width * 0.7 : width;
    ctx.beginPath();
    ctx.moveTo(p.x + Math.cos(a) * r, p.y + Math.sin(a) * r);
    ctx.lineTo(p.x + Math.cos(a) * d, p.y + Math.sin(a) * d);
    ctx.stroke();
    if (ray.kind === HIT_NONE) return;
    ctx.beginPath();
    ctx.arc(p.x + Math.cos(a) * d, p.y + Math.sin(a) * d, width * 1.8, 0, 2 * Math.PI);
    ctx.fill();
  });
  ctx.globalAlpha = 1;
}

const pose: Pose = { x: 0, y: 0, heading: 0 };

export interface RealmLayer extends Layer {
  pickAt(x: number, y: number): boolean; // CSS px on the canvas: follow the creature there, false when there is none
}

const TRACK = 10; // places kept of each creature
const TRACK_EVERY = 6; // ticks between them
const TRACK_REACH = 200; // world units: longer than any track

// The way each creature came, as on the map above.
class Tracks {
  private readonly of = new Map<number, number[]>(); // creature id to x, y of its last places
  private at = 0; // the tick of the last place

  add(life: Life): void {
    const { tick, members } = life.eco;
    const since = tick - this.at;
    if (since >= 0 && since < TRACK_EVERY) return;
    if (since < 0 || since > 3 * TRACK_EVERY) this.of.clear(); // a new world, or it moved on while another section was on screen
    this.at = tick;
    for (const id of this.of.keys()) if (!life.eco.get(id)) this.of.delete(id);
    for (const m of members) {
      const xy = this.of.get(m.id) ?? [];
      if (xy.length === 0) this.of.set(m.id, xy);
      if (xy.push(m.creature.state.x, m.creature.state.y) > 2 * TRACK) xy.splice(0, 2);
    }
  }

  // Ends at the place the creature is drawn at. It gets fainter towards its start.
  draw(ctx: CanvasRenderingContext2D, m: EcoCreature, to: Pose): void {
    const xy = this.of.get(m.id);
    if (!xy) return;
    ctx.strokeStyle = `hsl(${m.hue}, 85%, 68%)`;
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    const n = xy.length / 2;
    for (let i = 0; i < n; i++) {
      ctx.globalAlpha = (0.75 * (i + 1)) / n;
      ctx.beginPath();
      ctx.moveTo(xy[2 * i]!, xy[2 * i + 1]!);
      ctx.lineTo(i + 1 < n ? xy[2 * i + 2]! : to.x, i + 1 < n ? xy[2 * i + 3]! : to.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
}

// The crowd: the camera keeps the followed creature in the free part of the picture, but moves slowly.
export function realmLayer(canvas: HTMLCanvasElement, meadow: Meadow, life: () => Life | null): RealmLayer {
  let cam: { x: number; y: number } | null = null;
  let k = 1;
  let x0 = 0;
  let y0 = 0;
  const tracks = new Tracks();
  return {
    canvas,
    maxDpr: 2,
    draw(ctx, w, h, dt) {
      const l = life();
      l?.advance(dt);
      if (l) tracks.add(l);
      k = Math.max(w / WORLD_W, h / WORLD_H, w < 700 ? 0.85 : Math.max(1.15, w / 1250));
      const m = l?.followed;
      const want = m && l ? l.pose(m, pose) : { x: WORLD_W / 2, y: WORLD_H / 2 };
      const shift = w < 700 ? 0 : (0.14 * w) / k; // the text is on the left
      const target = { x: want.x - shift, y: want.y };
      const f = cam ? 1 - Math.exp(-dt * 0.8) : 1;
      cam ??= { ...target };
      cam.x += (target.x - cam.x) * f;
      cam.y += (target.y - cam.y) * f;
      const inside = (v: number, half: number, size: number): number => (2 * half >= size ? size / 2 : Math.min(size - half, Math.max(half, v)));
      x0 = inside(cam.x, w / k / 2, WORLD_W) - w / k / 2;
      y0 = inside(cam.y, h / k / 2, WORLD_H) - h / k / 2;
      ctx.scale(k, k);
      ctx.translate(-x0, -y0);
      meadow.draw(ctx);
      if (!l) return;
      items(ctx, l, 1);
      const outside = (p: Pose, margin: number): boolean => p.x < x0 - margin || p.y < y0 - margin || p.x > x0 + w / k + margin || p.y > y0 + h / k + margin;
      for (const c of l.eco.members) if (!outside(l.pose(c, pose), TRACK_REACH)) tracks.draw(ctx, c, pose);
      const chosen = l.followed;
      if (chosen) rays(ctx, chosen, l.pose(chosen, pose), 1.6, 0.9);
      for (const c of l.eco.members) {
        l.pose(c, pose);
        if (outside(pose, 30)) continue;
        const age = Math.min(1, c.ageTicks / 12);
        body(ctx, c, pose, 12 * (0.4 + 0.6 * age));
      }
      if (chosen) {
        l.pose(chosen, pose);
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(pose.x, pose.y, 27, 0, 2 * Math.PI);
        ctx.stroke();
      }
    },
    pickAt(x, y) {
      const l = life();
      const m = l?.near(x0 + x / k, y0 + y / k, 40);
      if (!l || !m) return false;
      l.follow(m);
      return true;
    },
  };
}

// One creature in the middle of the disc its rays can reach. Past that it knows nothing, so nothing is drawn.
export function sightLayer(canvas: HTMLCanvasElement, meadow: Meadow, life: () => Life | null): Layer {
  let reach = 0; // eased, so another creature with longer rays widens the disc
  const eye: Pose = { x: 0, y: 0, heading: 0 };
  return {
    canvas,
    maxDpr: 2,
    draw(ctx, w, h, dt) {
      const l = life();
      l?.advance(dt);
      ctx.clearRect(0, 0, w, h);
      const m = l?.followed;
      if (!l || !m) { // still loading: the empty ground
        ctx.save();
        ctx.beginPath();
        ctx.arc(w / 2, h / 2, Math.min(w, h) / 2 - 2, 0, 2 * Math.PI);
        ctx.clip();
        ctx.scale(w / 380, w / 380);
        ctx.translate(-WORLD_W / 4, -WORLD_H / 3);
        meadow.draw(ctx);
        ctx.restore();
        return;
      }
      const want = m.creature.plan.rayLength + 6;
      reach = reach ? reach + (want - reach) * (1 - Math.exp(-dt * 4)) : want;
      const R = Math.min(w, h) / 2 - 2;
      const k = R / reach;
      l.pose(m, eye);
      ctx.save();
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, R, 0, 2 * Math.PI);
      ctx.clip();
      ctx.fillStyle = "#080d0a"; // past the walls
      ctx.fillRect(0, 0, w, h);
      ctx.translate(w / 2, h / 2);
      ctx.scale(k, k);
      ctx.translate(-eye.x, -eye.y);
      meadow.draw(ctx);
      ctx.strokeStyle = themeColors().gold;
      ctx.lineWidth = 3;
      ctx.strokeRect(0, 0, WORLD_W, WORLD_H);
      items(ctx, l, 1.1);
      rays(ctx, m, eye, 1.4, 1);
      for (const c of l.eco.members) {
        l.pose(c, pose);
        if (Math.hypot(pose.x - eye.x, pose.y - eye.y) < reach + 24) body(ctx, c, pose, 12);
      }
      ctx.restore();
      ctx.strokeStyle = "rgba(230, 244, 234, 0.5)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, R, 0, 2 * Math.PI);
      ctx.stroke();
    },
  };
}
