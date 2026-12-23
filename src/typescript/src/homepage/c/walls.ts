import { distance } from "../../ui/edt.ts";

// Everything solid in a room is a set of discs, which is what the engine's rays and bumps know (sim/terrain.ts). owner says which wall a disc belongs to.
export interface Disc {
  x: number;
  y: number;
  r: number;
  owner: number;
}

const SPACING = 0.5; // of the disc radius: an edge scallops by about 3% of it
const MIN_R = 6;

// Discs along the line from (x0, y0) to (x1, y1), both ends included.
function row(out: Disc[], owner: number, x0: number, y0: number, x1: number, y1: number, r: number): void {
  const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / (SPACING * r)));
  for (let i = 0; i <= n; i++) out.push({ x: x0 + ((x1 - x0) * i) / n, y: y0 + ((y1 - y0) * i) / n, r, owner });
}

const FILL_R = 32; // discs inside a rectangle, so that no food or creature is ever placed there
const FILL_STEP = 54;

// A rectangle with round corners: a row of discs along the edge and a loose grid inside.
export function rectWall(owner: number, x: number, y: number, w: number, h: number, corner: number): Disc[] {
  const r = Math.max(MIN_R, Math.min(corner, w / 2, h / 2));
  const [x0, y0, x1, y1] = [x + r, y + r, Math.max(x + r, x + w - r), Math.max(y + r, y + h - r)];
  const out: Disc[] = [];
  row(out, owner, x0, y0, x1, y0, r);
  row(out, owner, x1, y0, x1, y1, r);
  row(out, owner, x1, y1, x0, y1, r);
  row(out, owner, x0, y1, x0, y0, r);
  const [nx, ny] = [w, h].map((side) => Math.ceil(Math.max(0, side - 2 * FILL_R) / FILL_STEP)) as [number, number];
  if (Math.min(w, h) > 2 * FILL_R) {
    for (let i = 0; i <= nx; i++) for (let j = 0; j <= ny; j++) out.push({ x: x + FILL_R + ((w - 2 * FILL_R) * i) / nx, y: y + FILL_R + ((h - 2 * FILL_R) * j) / ny, r: FILL_R, owner });
  }
  return out;
}

// Turns a w x h room with square corners into one with round corners: discs outside each corner's arc.
export function cornerWalls(owner: number, w: number, h: number, corner: number): Disc[] {
  const R = Math.min(corner, w / 2, h / 2);
  const r = Math.max(20, 0.4 * R);
  const n = Math.ceil((Math.PI / 2) * (R + r) / (SPACING * r));
  const out: Disc[] = [];
  for (const [cx, cy, a0] of [[R, R, Math.PI], [w - R, R, 1.5 * Math.PI], [w - R, h - R, 0], [R, h - R, 0.5 * Math.PI]] as const) {
    for (let i = 0; i <= n; i++) {
      const a = a0 + ((Math.PI / 2) * i) / n;
      out.push({ x: cx + (R + r) * Math.cos(a), y: cy + (R + r) * Math.sin(a), r, owner });
    }
  }
  return out;
}

// A shape given as a w x h mask (1 inside), such as a letter, covered by the largest discs that fit, big ones first. Holes count as solid.
// (x, y) is the mask's corner in the room and cell the size of one mask pixel there.
export function maskWall(owner: number, mask: Uint8Array, w: number, h: number, x: number, y: number, cell: number): Disc[] {
  const solid = fillHoles(mask, w, h);
  const depth = distance(solid, w, h);
  const order = [...depth.keys()].filter((i) => solid[i]).sort((a, b) => depth[b]! - depth[a]!);
  const covered = new Uint8Array(w * h);
  const out: Disc[] = [];
  for (const i of order) {
    if (covered[i]) continue;
    const cx = i % w;
    const cy = (i - cx) / w;
    const r = depth[i]!;
    const reach = r + 0.8; // a pixel of slack at the rim, so an edge is not covered by dozens of tiny discs
    out.push({ x: x + (cx + 0.5) * cell, y: y + (cy + 0.5) * cell, r: r * cell, owner });
    for (let py = Math.max(0, Math.ceil(cy - reach)); py <= Math.min(h - 1, cy + reach); py++) {
      for (let px = Math.max(0, Math.ceil(cx - reach)); px <= Math.min(w - 1, cx + reach); px++) if ((px - cx) ** 2 + (py - cy) ** 2 <= reach * reach) covered[py * w + px] = 1;
    }
  }
  return out;
}

// The mask with everything solid that cannot be reached from its border.
function fillHoles(mask: Uint8Array, w: number, h: number): Uint8Array {
  const open = new Uint8Array(w * h);
  const stack: number[] = [];
  const visit = (px: number, py: number): void => {
    const i = py * w + px;
    if (px < 0 || py < 0 || px >= w || py >= h || mask[i] || open[i]) return;
    open[i] = 1;
    stack.push(i);
  };
  for (let px = 0; px < w; px++) (visit(px, 0), visit(px, h - 1));
  for (let py = 0; py < h; py++) (visit(0, py), visit(w - 1, py));
  while (stack.length) {
    const i = stack.pop()!;
    const px = i % w;
    const py = (i - px) / w;
    visit(px + 1, py);
    visit(px - 1, py);
    visit(px, py + 1);
    visit(px, py - 1);
  }
  return open.map((v) => 1 - v);
}
