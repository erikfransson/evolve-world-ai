import { createRng } from "../../sim/rng.ts";
import { wrapAngle } from "../../sim/angle.ts";
import { REALMS as HOMES } from "../shared/plate/realms.ts";
import type { Ground } from "./ground.ts";
import type { Layer } from "./loop.ts";

// First screen: the whole Live map from above, drifting, with creatures leaving short tracks behind them. The map and its realms are the real ones.
// The creatures are a sketch: each family wanders in the realm it starts in, now and then one moves to the Commons and on. At this height a real one would
// be half a pixel, so the dots are far bigger. The sections below run the real engine.
export const MAP_W = 1600; // map units of this file, 37.5 world units each
export const MAP_H = 1000;

// How far each family's creatures spread around the middle of their home.
const SPREAD: Record<string, readonly [rx: number, ry: number]> = { juggernaut: [120, 66], oracle: [122, 62], gentle: [128, 52], grazer: [125, 66], rammer: [112, 56], pathfinder: [128, 76] };
export const REALMS = HOMES.map((r) => {
  const [rx, ry] = SPREAD[r.founder]!;
  return { name: r.title, x: r.x * MAP_W, y: r.y * MAP_H, hue: r.hue, rx, ry };
});
const COMMONS = { x: 800, y: 500, rx: 150, ry: 120 };
const TARGET = REALMS[5]!; // scrolling moves in on this realm, the one the next section shows

const FAMILY = 52; // creatures
const PACE = 15; // map units per second
const TURN = 1.6; // radians per second at most
const STAY = 110; // seconds a creature stays at home, on average
const VISIT = 25; // and in the Commons
const TICK = 1 / 20; // seconds
const WARMUP = 1400; // ticks before the first picture
const MARGIN = 1.1; // how much closer than the whole map the picture starts, which leaves room to drift
const DRIFT = 9; // CSS px per second at most
const DIVE = 1.5; // how much closer the end of the scroll is
const TRACK = 9; // places kept of each creature
const TRACK_EVERY = 7; // ticks between them
const NAMES_UNTIL = 0.5; // share of the height above which the names are printed, clear of the title

interface Dot {
  x: number;
  y: number;
  heading: number;
  realm: number;
  away: boolean; // in the Commons
  hue: number;
  track: Float32Array; // x, y of its last places
  n: number;
}

const ease = (t: number): number => t * t * (3 - 2 * t);

export function atlasLayer(canvas: HTMLCanvasElement, ground: Ground, still: boolean): Layer {
  const rng = createRng(11);
  const dots = REALMS.flatMap((r, realm) => Array.from({ length: FAMILY }, (): Dot => ({
    x: r.x + rng.range(-0.7, 0.7) * r.rx, y: r.y + rng.range(-0.7, 0.7) * r.ry, heading: rng.range(0, 2 * Math.PI), realm, away: false, hue: r.hue + rng.range(-12, 12), track: new Float32Array(2 * TRACK), n: 0,
  })));
  let tick = 0;
  let now = 0; // seconds of drifting
  let due = 0; // ticks

  function step(): void {
    tick++;
    for (const d of dots) {
      if (rng.next() < TICK / (d.away ? VISIT : STAY)) d.away = !d.away;
      const home = d.away ? COMMONS : REALMS[d.realm]!;
      const dx = (home.x - d.x) / home.rx;
      const dy = (home.y - d.y) / home.ry;
      const out = dx * dx + dy * dy > 1;
      const want = out ? wrapAngle(Math.atan2(home.y - d.y, home.x - d.x) - d.heading) * 2 : 0;
      d.heading += (Math.max(-TURN, Math.min(TURN, want)) + rng.range(-3.2, 3.2)) * TICK;
      d.x += Math.cos(d.heading) * PACE * TICK;
      d.y += Math.sin(d.heading) * PACE * TICK;
      if (tick % TRACK_EVERY) continue;
      if (d.n === TRACK) d.track.copyWithin(0, 2);
      else d.n++;
      d.track[2 * d.n - 2] = d.x;
      d.track[2 * d.n - 1] = d.y;
    }
  }
  for (let i = 0; i < WARMUP; i++) step();

  return {
    canvas,
    maxDpr: 2,
    draw(ctx, w, h, dt) {
      now += dt;
      for (due += dt / TICK; due >= 1; due--) step();

      // The camera: across the whole map while the page is at the top, down to one realm as it scrolls away.
      const p = still ? 0 : ease(Math.min(1, Math.max(0, -canvas.getBoundingClientRect().top / h)));
      const base = Math.max(w / MAP_W, h / MAP_H) * MARGIN;
      const k = base * (1 + DIVE * p);
      const sway = (room: number, phase: number): number => (room > 0 ? room * Math.sin(phase + (now * DRIFT) / (base * Math.max(40, room))) : 0);
      const roomX = (MAP_W - w / base) / 2;
      const roomY = (MAP_H - h / base) / 2;
      const clampTo = (v: number, half: number, size: number): number => Math.min(size - half, Math.max(half, v));
      const cx = clampTo(MAP_W / 2 + sway(roomX, 0.55) * (1 - p) + (TARGET.x - MAP_W / 2) * p, w / k / 2, MAP_W);
      const cy = clampTo(MAP_H / 2 + sway(roomY, -0.6) * (1 - p) + (TARGET.y - MAP_H / 2) * p, h / k / 2, MAP_H);
      const x0 = cx - w / k / 2;
      const y0 = cy - h / k / 2;

      ctx.fillStyle = "#101f20";
      ctx.fillRect(0, 0, w, h);
      const picture = ground.get();
      if (picture) {
        const s = picture.width / MAP_W;
        ctx.drawImage(picture, x0 * s, y0 * s, (w / k) * s, (h / k) * s, 0, 0, w, h);
      }

      // The creatures and their tracks; between two ticks they are drawn a little ahead.
      const size = 1.9 + 0.5 * Math.min(1.6, k) + 2 * p;
      ctx.lineCap = ctx.lineJoin = "round";
      for (const d of dots) {
        const x = (d.x + Math.cos(d.heading) * PACE * TICK * due - x0) * k;
        const y = (d.y + Math.sin(d.heading) * PACE * TICK * due - y0) * k;
        if (x < -60 || y < -60 || x > w + 60 || y > h + 60) continue;
        ctx.globalAlpha = 0.5;
        ctx.strokeStyle = `hsl(${d.hue}, 85%, 68%)`;
        ctx.lineWidth = size * 0.5;
        ctx.beginPath();
        ctx.moveTo((d.track[0]! - x0) * k, (d.track[1]! - y0) * k);
        for (let i = 1; i < d.n; i++) ctx.lineTo((d.track[2 * i]! - x0) * k, (d.track[2 * i + 1]! - y0) * k);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.fillStyle = `hsl(${d.hue}, 88%, 70%)`;
        ctx.strokeStyle = "rgba(4, 14, 12, 0.75)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(x, y, size, 0, 2 * Math.PI);
        ctx.fill();
        ctx.stroke();
      }

      // Names of the realms, printed over the map like on an atlas.
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = `600 ${Math.round(Math.min(17, 11 + w / 250))}px Archivo, Inter, sans-serif`;
      if ("letterSpacing" in ctx) ctx.letterSpacing = "0.06em";
      ctx.fillStyle = "#fff";
      ctx.strokeStyle = "rgba(6, 16, 15, 0.7)";
      ctx.lineWidth = 4;
      for (const r of REALMS) {
        const x = (r.x - x0) * k;
        const y = (r.y - y0) * k;
        ctx.globalAlpha = 0.85 * (1 - p) * Math.min(1, Math.max(0, (NAMES_UNTIL - y / h) * 25)) * Math.min(1, Math.max(0, (y - 60) / 30));
        if (ctx.globalAlpha === 0) continue;
        if (picture) { // clean ground under the name, so no creature or track runs through a letter
          const s = picture.width / MAP_W;
          const bw = ctx.measureText(r.name).width + 14;
          ctx.drawImage(picture, (x0 + (x - bw / 2) / k) * s, (y0 + (y - 12) / k) * s, (bw / k) * s, (24 / k) * s, x - bw / 2, y - 12, bw, 24);
        }
        ctx.strokeText(r.name, x, y);
        ctx.fillText(r.name, x, y);
      }
      if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
      ctx.globalAlpha = 1;
    },
  };
}
