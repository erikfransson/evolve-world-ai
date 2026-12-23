// Nearest-segment and inside tests over a list of segments, for an outline's distance field (mapBuild makeShape). The segments sit in one array as (ax, ay, bx, by) in index order.
// The loops are written out in one method each, with no call per box: a shared helper for the box distance cost 10 to 15% of the build.
export const SEG_BLOCK = 8; // consecutive segments per bounding box
const BLOCK_GROUP = 8; // blocks per group, a power of two (the search tests a group when its first block comes up)

let segU = 0; // the position along the segment of the last toSegment (a hot loop, so no allocation)
// Squared distance from (x, y) to the segment a-b, with the position along it in 0 .. 1 left in segU.
function toSegment(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  segU = u;
  const ex = x - ax - u * dx;
  const ey = y - ay - u * dy;
  return ex * ex + ey * ey;
}

export class SegmentIndex {
  seg = 0; // the segment nearest the last nearest2 query
  u = 0; // and the position along it, 0 .. 1
  private near = 0; // the segment nearest the previous query, tried first: lattice queries run in order, so it is usually still close and prunes the rest
  private readonly s: Float64Array;
  private readonly n: number;
  private readonly blocks: number;
  private readonly bx0: Float64Array; // the bounding box of each block of SEG_BLOCK segments
  private readonly bx1: Float64Array;
  private readonly by0: Float64Array;
  private readonly by1: Float64Array;
  private readonly gx0: Float64Array; // and of each group of BLOCK_GROUP blocks
  private readonly gx1: Float64Array;
  private readonly gy0: Float64Array;
  private readonly gy1: Float64Array;

  constructor(s: Float64Array) {
    this.s = s;
    this.n = s.length / 4;
    this.blocks = Math.ceil(this.n / SEG_BLOCK);
    const groups = Math.ceil(this.blocks / BLOCK_GROUP);
    const lo = (len: number): Float64Array => new Float64Array(len).fill(Infinity);
    const hi = (len: number): Float64Array => new Float64Array(len).fill(-Infinity);
    this.bx0 = lo(this.blocks);
    this.bx1 = hi(this.blocks);
    this.by0 = lo(this.blocks);
    this.by1 = hi(this.blocks);
    this.gx0 = lo(groups);
    this.gx1 = hi(groups);
    this.gy0 = lo(groups);
    this.gy1 = hi(groups);
    for (let i = 0; i < this.n; i++) {
      const k = Math.floor(i / SEG_BLOCK);
      for (let e = 0; e < 4; e += 2) {
        this.bx0[k] = Math.min(this.bx0[k]!, s[4 * i + e]!);
        this.bx1[k] = Math.max(this.bx1[k]!, s[4 * i + e]!);
        this.by0[k] = Math.min(this.by0[k]!, s[4 * i + e + 1]!);
        this.by1[k] = Math.max(this.by1[k]!, s[4 * i + e + 1]!);
      }
    }
    for (let k = 0; k < this.blocks; k++) {
      const g = Math.floor(k / BLOCK_GROUP);
      this.gx0[g] = Math.min(this.gx0[g]!, this.bx0[k]!);
      this.gx1[g] = Math.max(this.gx1[g]!, this.bx1[k]!);
      this.gy0[g] = Math.min(this.gy0[g]!, this.by0[k]!);
      this.gy1[g] = Math.max(this.gy1[g]!, this.by1[k]!);
    }
  }

  // The squared distance from (x, y) to the nearest segment, which is left in seg with the position along it in u. Ties keep the first one found, the previous query's segment first.
  nearest2(x: number, y: number): number {
    const s = this.s;
    const near = this.near;
    let m = toSegment(x, y, s[4 * near]!, s[4 * near + 1]!, s[4 * near + 2]!, s[4 * near + 3]!);
    let bt = near;
    let u = segU;
    for (let blk = 0; blk < this.blocks; blk++) {
      if ((blk & (BLOCK_GROUP - 1)) === 0) {
        const g = blk / BLOCK_GROUP;
        const gox = Math.max(this.gx0[g]! - x, 0, x - this.gx1[g]!);
        const goy = Math.max(this.gy0[g]! - y, 0, y - this.gy1[g]!);
        if (gox * gox + goy * goy >= m) {
          blk += BLOCK_GROUP - 1;
          continue;
        }
      }
      const ox = Math.max(this.bx0[blk]! - x, 0, x - this.bx1[blk]!); // distance from the point to the block's box: a block it cannot beat holds no nearer segment
      const oy = Math.max(this.by0[blk]! - y, 0, y - this.by1[blk]!);
      if (ox * ox + oy * oy >= m) continue;
      for (let i = blk * SEG_BLOCK, end = Math.min(this.n, i + SEG_BLOCK); i < end; i++) {
        const ax = s[4 * i]!;
        const ay = s[4 * i + 1]!;
        const bx = s[4 * i + 2]!;
        const by = s[4 * i + 3]!;
        const sx = Math.max(Math.min(ax, bx) - x, 0, x - Math.max(ax, bx)); // distance from the point to the segment's box
        const sy = Math.max(Math.min(ay, by) - y, 0, y - Math.max(ay, by));
        if (sx * sx + sy * sy >= m) continue;
        const d = toSegment(x, y, ax, ay, bx, by);
        if (d < m) {
          m = d;
          bt = i;
          u = segU;
        }
      }
    }
    this.near = bt;
    this.seg = bt;
    this.u = u;
    return m;
  }

  // insidePolygon (geom/contour.ts) for the polygon whose segment i runs from point j to point i, skipping the blocks whose edges all lie on one side of the ray's height (they never toggle).
  inside(x: number, y: number): boolean {
    const s = this.s;
    let c = false;
    for (let blk = 0; blk < this.blocks; blk++) {
      if ((blk & (BLOCK_GROUP - 1)) === 0 && (y >= this.gy1[blk / BLOCK_GROUP]! || y < this.gy0[blk / BLOCK_GROUP]!)) {
        blk += BLOCK_GROUP - 1;
        continue;
      }
      if (y >= this.by1[blk]! || y < this.by0[blk]!) continue;
      for (let i = blk * SEG_BLOCK, end = Math.min(this.n, i + SEG_BLOCK); i < end; i++) {
        const xj = s[4 * i]!;
        const yj = s[4 * i + 1]!;
        const xi = s[4 * i + 2]!;
        const yi = s[4 * i + 3]!;
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
      }
    }
    return c;
  }
}
