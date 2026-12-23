import { HIT_CREATURE, HIT_FOOD, HIT_NONE, HIT_WALL } from "../../sim/types.ts";
import { RADIUS } from "./room.ts";
import type { Member, Room } from "./room.ts";

// Draws a room in flat colour. Units are world units; the caller has set the transform and cleared the canvas.

// The colours of one room, read from the stylesheet (see look()).
export interface Look {
  ground: string;
  ink: string; // rays, the ring and the line to the brain panel
  food: string;
  families: string[]; // one colour per founder
}

const POP_TICKS = 9;
const EFFECT_TICKS = 18;

// The --pg-* colours as they stand on el, so a tile can carry its own.
export function look(el: Element): Look {
  const style = getComputedStyle(el);
  const read = (name: string): string => style.getPropertyValue(`--pg-${name}`).trim() || "#888";
  return { ground: read("ground"), ink: read("ink"), food: read("food"), families: [1, 2, 3, 4, 5].map((i) => read(`c${i}`)) };
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const pop = (t: number): number => (t >= 1 ? 1 : Math.max(0, 1 + 2.7 * (t - 1) ** 3 + 1.7 * (t - 1) ** 2)); // grows a little past full size and settles

export interface PaintOptions {
  between: number; // 0 to 1: how far from the last tick's pose to this one's
  px: number; // one CSS pixel in world units
  still: boolean; // a picture that will not move on: nothing half grown or half faded
  rays: (m: Member) => number; // strength of a creature's rays, 0 for none
}

export function paintRoom(ctx: CanvasRenderingContext2D, room: Room, c: Look, { between, px, still, rays }: PaintOptions): void {
  const now = still ? Infinity : room.tick - 1 + between;
  const { world, members, effects, bornAt } = room;

  ctx.fillStyle = c.food;
  ctx.beginPath();
  for (let i = 0; i < world.count; i++) {
    if (world.kinds[i] !== HIT_FOOD) continue;
    const r = (world.itemRadius + 1) * pop((now - bornAt[i]!) / POP_TICKS);
    if (r <= 0) continue;
    ctx.moveTo(world.xs[i]! + r, world.ys[i]!);
    ctx.arc(world.xs[i]!, world.ys[i]!, r, 0, 2 * Math.PI);
  }
  ctx.fill();

  ctx.lineCap = "round";
  for (const m of members) if (m.fading < 0) paintRays(ctx, m, c, between, px, rays(m));
  ctx.globalAlpha = 1;

  for (const e of effects) {
    const t = (now - e.at) / EFFECT_TICKS;
    if (t < 0 || t >= 1) continue;
    const out = 1 - (1 - t) ** 3;
    ctx.globalAlpha = 1 - t;
    ctx.strokeStyle = e.kind === "drop" ? c.food : c.families[e.family]!;
    ctx.lineWidth = (e.kind === "birth" ? 4 : 2.5) * (1 - t) * px + 0.3;
    ctx.beginPath();
    ctx.arc(e.x, e.y, e.kind === "birth" ? RADIUS * (1 + 2.4 * out) : 5 + 13 * out, 0, 2 * Math.PI);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  for (const m of members) {
    const s = m.creature.state;
    const x = lerp(m.px, s.x, between);
    const y = lerp(m.py, s.y, between);
    const h = lerp(m.ph, s.heading, between);
    const r = RADIUS * (m.fading < 0 ? 1 : Math.max(0, 1 - (now - m.fading) / 24));
    if (r <= 0) continue;
    ctx.fillStyle = c.families[m.family]!;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = c.ground; // the pointer, as on a dial: it looks where it goes
    ctx.beginPath();
    ctx.arc(x + Math.cos(h) * r * 0.55, y + Math.sin(h) * r * 0.55, r * 0.24, 0, 2 * Math.PI);
    ctx.fill();
  }
}

// Each ray from the body to what it hits, with a dot in the colour of the thing.
function paintRays(ctx: CanvasRenderingContext2D, m: Member, c: Look, between: number, px: number, strength: number): void {
  if (strength <= 0) return;
  const { creature } = m;
  const s = creature.state;
  const x = lerp(m.px, s.x, between);
  const y = lerp(m.py, s.y, between);
  const h = lerp(m.ph, s.heading, between);
  const length = creature.plan.rayLength;
  creature.rays.forEach((ray, i) => {
    const a = h + creature.rayOffsets[i]!;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    const d = ray.kind === HIT_NONE ? length : length * (1 - ray.closeness);
    if (d <= RADIUS) return;
    const hit = ray.kind === HIT_FOOD || ray.kind === HIT_CREATURE;
    ctx.strokeStyle = ctx.fillStyle = ray.kind === HIT_FOOD ? c.food : c.ink;
    ctx.globalAlpha = strength * (hit ? 1 : ray.kind === HIT_WALL ? 0.55 : 0.28);
    ctx.lineWidth = (hit ? 1.8 : 1.1) * px;
    ctx.beginPath();
    ctx.moveTo(x + cos * RADIUS, y + sin * RADIUS);
    ctx.lineTo(x + cos * d, y + sin * d);
    ctx.stroke();
    if (ray.kind === HIT_NONE) return;
    ctx.beginPath();
    ctx.arc(x + cos * d, y + sin * d, (hit ? 3 : 2) * px, 0, 2 * Math.PI);
    ctx.fill();
  });
}

// A ring around one creature and a line from it to the panel that shows its brain.
export function paintCallout(ctx: CanvasRenderingContext2D, m: Member, between: number, c: Look, px: number, from: { x: number; y: number; w: number; h: number }): void {
  const s = m.creature.state;
  const x = lerp(m.px, s.x, between);
  const y = lerp(m.py, s.y, between);
  const ax = Math.min(from.x + from.w - 24 * px, Math.max(from.x + 24 * px, x));
  const ay = Math.min(from.y + from.h, Math.max(from.y, y));
  const d = Math.hypot(x - ax, y - ay);
  const r = RADIUS + 5 * px;
  ctx.strokeStyle = ctx.fillStyle = c.ink;
  ctx.lineWidth = 2 * px;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, 2 * Math.PI);
  if (d > r) {
    ctx.moveTo(x + ((ax - x) / d) * r, y + ((ay - y) / d) * r);
    ctx.lineTo(ax, ay);
  }
  ctx.stroke();
}
