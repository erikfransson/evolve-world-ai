// @vitest-environment node
import { insidePolygon } from "../../src/typescript/src/geom/contour.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { packMap } from "../../src/typescript/src/sim/maps/mapParts.ts";
import { Terrain } from "../../src/typescript/src/sim/terrain.ts";
import { buildMap, buildPaint, catmull, checkSpec, LATTICE, makeShape, roughnessSkips } from "../../src/typescript/src/sim/maps/mapBuild.ts";
import { MAPS } from "../../src/typescript/src/sim/maps/index.ts";
import { SEG_BLOCK, SegmentIndex } from "../../src/typescript/src/sim/maps/segmentIndex.ts";
import type { MapSpec } from "../../src/typescript/src/sim/maps/mapBuild.ts";
import { nearestSeen, sqDist2d } from "../../src/typescript/src/sim/maps/fillUnreachable.ts";

// The map builder's speedups against plain references written here: every one must give the same bits as the straightforward code it replaced.

const rngOf = (seed: number): (() => number) => createRng(seed).next;
const segDist2 = (x: number, y: number, ax: number, ay: number, bx: number, by: number): number => {
  const dx = bx - ax;
  const dy = by - ay;
  const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  const ex = x - ax - u * dx;
  const ey = y - ay - u * dy;
  return ex * ex + ey * ey;
};
const randomPoints = (rnd: () => number, n: number, range: number, grid: boolean): [number, number][] =>
  Array.from({ length: n }, () => (grid ? [Math.floor(rnd() * range), Math.floor(rnd() * range)] : [rnd() * range, rnd() * range]));

// Segment i of a polygon runs from point i - 1 (the last for i = 0) to point i.
const polygonSegments = (flat: Float64Array): Float64Array => {
  const n = flat.length / 2;
  return Float64Array.from({ length: 4 * n }, (_, q) => flat[2 * (Math.floor(q / 4) - (q % 4 < 2 ? 1 : 0) + n) % (2 * n) + (q % 2)]!);
};

describe("block boxes of an outline's segments", () => {
  it("SegmentIndex.nearest2 equals the plain minimum over every segment, and names the segment it found", () => {
    const rnd = rngOf(13);
    for (let t = 0; t < 200; t++) {
      const n = 2 + Math.floor(rnd() * 80);
      const grid = t % 2 === 0;
      const flat = Float64Array.from(randomPoints(rnd, n, grid ? 8 : 1000, grid).flat());
      const segs = polygonSegments(flat);
      const ix = new SegmentIndex(segs);
      for (let q = 0; q < 60; q++) {
        const x = grid ? Math.floor(rnd() * 100) / 10 - 1 : rnd() * 1200 - 100;
        const y = grid ? Math.floor(rnd() * 100) / 10 - 1 : rnd() * 1200 - 100;
        let m = Infinity;
        for (let i = 0; i < n; i++) m = Math.min(m, segDist2(x, y, segs[4 * i]!, segs[4 * i + 1]!, segs[4 * i + 2]!, segs[4 * i + 3]!));
        const got = ix.nearest2(x, y);
        const i = ix.seg;
        expect(segDist2(x, y, segs[4 * i]!, segs[4 * i + 1]!, segs[4 * i + 2]!, segs[4 * i + 3]!)).toBe(got); // the segment it names has the distance it returns, bit for bit
        expect(Math.abs(got - m)).toBeLessThanOrEqual(1e-9 * (1 + m)); // and no segment is nearer, but a reversed twin of it may differ by rounding (the pruning skips it)
      }
    }
  });

  it("SegmentIndex.inside equals insidePolygon on polygons with repeated points and ties", () => {
    const rnd = rngOf(11);
    for (let t = 0; t < 400; t++) {
      const n = 3 + Math.floor(rnd() * 60);
      const grid = t % 2 === 0;
      const flat = Float64Array.from(randomPoints(rnd, n, grid ? 8 : 1000, grid).flat());
      const ix = new SegmentIndex(polygonSegments(flat));
      for (let q = 0; q < 60; q++) {
        const x = grid ? Math.floor(rnd() * 90) / 10 : rnd() * 1000;
        const y = grid ? Math.floor(rnd() * 90) / 10 : rnd() * 1000;
        expect(ix.inside(x, y)).toBe(insidePolygon(flat, x, y));
      }
    }
  });

  it("the lattice distance of a polygon or path outline equals a plain loop over every segment", () => {
    const rnd = rngOf(12);
    for (let t = 0; t < 40; t++) {
      const poly = t % 2 === 0;
      const pts = randomPoints(rnd, 3 + Math.floor(rnd() * 22), 6000, false);
      const width = 100 + rnd() * 400;
      const shape = poly ? ({ type: "poly", pts } as const) : ({ type: "path", path: pts, w: pts.map(() => width) } as const);
      const sdf = makeShape({ shape, warp: 0, rough: 0 }, 7 + t, 1, 1, 800);
      const curve = catmull(pts, poly, poly ? 14 : 12); // the samples per segment makeShape uses for a polygon and a path (mapBuild.ts)
      expect(curve.length).toBeGreaterThan(2 * SEG_BLOCK); // several blocks
      const flat = Float64Array.from(curve.flat());
      const n = curve.length;
      const lc = Math.ceil((sdf.pad.x1 - sdf.pad.x0) / LATTICE) + 2;
      const lr = Math.ceil((sdf.pad.y1 - sdf.pad.y0) / LATTICE) + 2;
      for (let k = 0; k < 120; k++) {
        const i = Math.floor(rnd() * (lc - 2));
        const j = Math.floor(rnd() * (lr - 2));
        const x = sdf.pad.x0 + i * LATTICE;
        const y = sdf.pad.y0 + j * LATTICE;
        let m = Infinity;
        for (let s = 0; s < (poly ? n : n - 1); s++) {
          const a = poly ? (s === 0 ? n - 1 : s - 1) : s;
          const b = poly ? s : s + 1;
          m = Math.min(m, segDist2(x, y, flat[2 * a]!, flat[2 * a + 1]!, flat[2 * b]!, flat[2 * b + 1]!));
        }
        const want = Math.fround(poly ? (insidePolygon(flat, x, y) ? -Math.sqrt(m) : Math.sqrt(m)) : Math.sqrt(m) - width / 2);
        expect(Math.abs(sdf(x, y) - want)).toBeLessThan(1e-6); // the node itself, up to the rounding of the lattice position
      }
    }
  });
});

describe("the distance transform and the ring search", () => {
  const seenRaster = (rnd: () => number, n: number, p: number): Uint8Array => Uint8Array.from({ length: n * n }, () => (rnd() < p ? 1 : 0));
  it("sqDist2d equals the brute force squared distance to the nearest source", () => {
    const rnd = rngOf(21);
    for (let t = 0; t < 60; t++) {
      const n = 1 + Math.floor(rnd() * 24);
      const seen = seenRaster(rnd, n, [0, 0.02, 0.2, 0.7][t % 4]!);
      const f = Float64Array.from(seen, (s) => (s ? 0 : Infinity));
      sqDist2d(f, n, new Float64Array(n), new Int32Array(n), new Float64Array(n + 1));
      for (let q = 0; q < n * n; q++) {
        let best = Infinity;
        for (let r = 0; r < n * n; r++) if (seen[r]) best = Math.min(best, (((r % n) - (q % n)) ** 2) + ((Math.floor(r / n) - Math.floor(q / n)) ** 2));
        expect(f[q]).toBe(best);
      }
    }
  });

  it("nearestSeen equals the square root of the transform, and gives up (false) on the wide cases", () => {
    const rnd = rngOf(22);
    const took = { ring: 0, gaveUp: 0 };
    for (let t = 0; t < 120; t++) {
      const n = 2 + Math.floor(rnd() * 60);
      const seen = seenRaster(rnd, n, [0, 0.0005, 0.01, 0.1, 0.5][t % 5]!);
      const cells = Array.from({ length: 1 + Math.floor(rnd() * 150) }, () => Math.floor(rnd() * n * n)).filter((q) => !seen[q]);
      const f = Float64Array.from(seen, (s) => (s ? 0 : Infinity));
      sqDist2d(f, n, new Float64Array(n), new Int32Array(n), new Float64Array(n + 1));
      const dist = new Float64Array(n * n).fill(-1);
      if (!nearestSeen(cells, seen, dist, n)) {
        took.gaveUp++;
        continue;
      }
      took.ring++;
      for (const q of cells) expect(dist[q]).toBe(Math.sqrt(f[q]!));
    }
    expect(took.ring).toBeGreaterThan(10);
    expect(took.gaveUp).toBeGreaterThan(5);
  });
});

describe("an outline with a cutoff", () => {
  // The cutoff is half the feather the outline is made for; a feather of 1e5 (the most checkSpec allows) has one beyond every distance in the box, so it is the plain outline.
  it("decides every comparison with the cutoff as the plain outline does, and agrees below it", () => {
    const rnd = rngOf(31);
    const roughs = [0, 5, 300, 1e-3, 1e-12, 450, 1e-300];
    for (let t = 0; t < 24; t++) {
      const rough = roughs[t % roughs.length]!;
      const pts = randomPoints(rnd, 5 + Math.floor(rnd() * 8), 5000, false);
      const layer = { shape: { type: "poly", pts } as const, warp: t % 3 === 0 ? 0 : 400, rough };
      const plain = makeShape(layer, 3 + t, 1, 1, 1e5);
      for (const feather of [0, 1, 800, 3000]) {
        const sdf = makeShape(layer, 3 + t, 1, 1, feather);
        const cut = feather / 2;
        for (let k = 0; k < 150; k++) {
          const x = sdf.pad.x0 + rnd() * (sdf.pad.x1 - sdf.pad.x0);
          const y = sdf.pad.y0 + rnd() * (sdf.pad.y1 - sdf.pad.y0);
          const full = plain(x, y);
          const got = sdf(x, y);
          expect(got > cut).toBe(full > cut);
          if (!(got > cut)) expect(got).toBe(full);
        }
      }
    }
  });
});

describe("the roughness skip", () => {
  it("never skips where the noise at its lowest, -1.4 rough, would bring the point to the cutoff", () => {
    const rnd = rngOf(32);
    let skipped = 0;
    for (let t = 0; t < 200000; t++) {
      const d = (rnd() - 0.5) * 2 * 10 ** (rnd() * 6);
      const rough = 10 ** (rnd() * 6 - 3);
      const full = d + rough * (0 - 0.5) * 2 + rough * 0.4 * (0 - 0.5) * 2; // fbm and valueNoise both at 0, the full path's lowest
      const cut = [full, full - 1e-9 * (1 + Math.abs(d)), full - rough * 0.01, full - rough * 0.15][t % 4]!;
      if (roughnessSkips(d, rough, cut)) {
        skipped++;
        expect(full > cut).toBe(true);
      }
    }
    expect(skipped).toBeGreaterThan(1000); // a bound that never skips would pass vacuously
  });

  it("skips a point far outside and keeps one near the cutoff", () => {
    expect(roughnessSkips(1000, 5, 0)).toBe(true);
    expect(roughnessSkips(7, 5, 0)).toBe(false);
  });
});

// Pinned digests of whole small builds, taken from the plain builder as it was before the block boxes, the per-row layer lists, the ring search and the
// roughness skip (perf2 at 0344fd37; regenerate by building the spec and hashing ground, food, poison, rock and the paint and winter bytes as digest does).
// maps.test.ts pins the shipped maps per MAP_BUILD; this pins a spec the shipped maps do not reach (every layer kind).
// Red after an intended change to what the builder makes: update it together with a MAP_BUILD bump, as there. Red alone means a speedup changed a map.
const small: MapSpec = {
  name: "speed-test", title: "speed", seed: 9, width: 7000, height: 4200, scale: 1, solidRock: true, baseFood: 0.8,
  layers: [
    { id: "base", shape: { type: "poly", pts: [[300, 300], [6700, 300], [6700, 3900], [300, 3900]] }, warp: 300, rough: 200, food: 1, paint: { rgb: [90, 120, 60], alpha: 0.6, tex: { scale: 500, cover: 0.4, rgb: [120, 100, 50], alpha: 0.7 } } },
    { id: "mud", shape: { type: "poly", pts: [[800, 900], [2600, 700], [3000, 2200], [1200, 2600]] }, warp: 400, rough: 150, feather: 600, mud: { coverage: 0.7, scale: 700 }, poison: 2, winterFood: 0.5 },
    { id: "firm", shape: { type: "path", path: [[500, 3300], [3000, 3000], [6500, 3400]], w: [500, 700, 400] }, wobble: 0.3, firm: { coverage: 0.8, scale: 600, pattern: "veins", keep: 0.7 }, paint: { rgb: [150, 150, 150], alpha: 0.5, crack: { scale: 400, width: 40 } } },
    { id: "far", shape: { type: "poly", pts: [[5200, 400], [6600, 500], [6400, 1500], [5300, 1400]] }, rough: 80, feather: 300, food: 0, clearMud: true },
  ],
  rock: [
    { id: "ridge", kind: "massif", cover: 1, shape: { type: "path", path: [[600, 2000], [3500, 1800], [6200, 2100]], w: [450, 550, 450] }, warp: 200, rough: 60, feather: 260, passes: [[3500, 1800, 160]] },
    { id: "scree", kind: "talus", cover: 0.14, shape: { type: "path", path: [[600, 2500], [3500, 2400], [6200, 2500]], w: [800, 800, 800] }, warp: 200, rough: 100, feather: 500 },
    { id: "tors", kind: "outcrop", cover: 0.05, shape: { type: "poly", pts: [[500, 300], [4800, 300], [4800, 800], [500, 800]] }, warp: 100, rough: 60, feather: 400, onMud: true },
  ],
};
const fnv = (h: number, a: Uint8Array): number => {
  for (let i = 0; i < a.length; i++) h = Math.imul(h ^ a[i]!, 0x01000193);
  return h;
};

const digest = (spec: MapSpec): { hash: string; discs: number; stones: number } => {
  const b = buildMap(spec);
  const p = packMap(new Terrain(b.rock, b.ground, spec.width, spec.height, b.weights))!;
  const paint = b.weights.paint;
  const h = [p.ground, p.food, p.poison, new Uint8Array(p.rock.buffer), ...(paint ? [paint] : []), ...(p.winter ? [p.winter] : [])].reduce(fnv, 0x811c9dc5) >>> 0;
  return { hash: h.toString(16), discs: b.rock.length, stones: b.stats!.stones };
};

describe("a whole small map", () => {
  it("builds the same bytes as the plain builder did", () => {
    expect(digest(small)).toEqual(PINNED);
  });
});
const PINNED = { hash: "fcf40e10", discs: 424, stones: 11 };
const PINNED_MIXED = { hash: "4fae88a2", discs: 398, stones: 7 };
const PINNED_WASHED = { hash: "e2d64f1a", discs: 426, stones: 11 };

// The bounds that let the builder skip work without checks for junk (mapBuild.ts LENGTH, SCALE_MIN, SCALE_MAX, COORD): each is accepted just inside and refused just outside.
describe("the outline bounds of a spec", () => {
  const layer = small.layers[1]!;
  const withLayer = (l: Partial<MapSpec["layers"][number]>): MapSpec => ({ ...small, layers: [{ ...layer, ...l }] });
  const accepts = (spec: MapSpec): boolean => {
    try {
      checkSpec(spec);
      return true;
    } catch {
      return false;
    }
  };

  it("accept every shipped spec and the specs of these tests", () => {
    for (const spec of [small, ...Object.values(MAPS)]) expect(accepts(spec)).toBe(true);
  });

  it("hold warp, rough, feather and band to 0 to 1e5", () => {
    for (const what of ["warp", "rough", "feather", "band"] as const) {
      for (const ok of [0, 1e-300, 1e5]) expect(accepts(withLayer({ [what]: ok })), `${what} ${ok}`).toBe(true);
      for (const bad of [-1e-300, -1, 1e5 * (1 + 1e-12), 1e300, NaN, Infinity, -Infinity]) expect(accepts(withLayer({ [what]: bad })), `${what} ${bad}`).toBe(false);
    }
    expect(accepts({ ...small, rock: [{ ...small.rock[1]!, feather: 1e5 + 1 }] })).toBe(false); // a rock layer too
  });

  it("hold edge to above 0 up to 1e5", () => {
    for (const ok of [1e-300, 380, 1e5]) expect(accepts(withLayer({ edge: ok }))).toBe(true);
    for (const bad of [0, -1, 1e5 + 1, NaN]) expect(accepts(withLayer({ edge: bad }))).toBe(false);
  });

  it("hold scale and fineScale to 1e-2 to 1e2", () => {
    for (const what of ["scale", "fineScale"] as const) {
      for (const ok of [1e-2, 0.7424, 1e2]) expect(accepts({ ...small, [what]: ok }), `${what} ${ok}`).toBe(true);
      for (const bad of [0, -0, 1e-2 * (1 - 1e-12), 1e2 * (1 + 1e-12), -1, NaN, Infinity]) expect(accepts({ ...small, [what]: bad }), `${what} ${bad}`).toBe(false);
    }
  });

  it("hold shape points and widths to 1e7 and finite", () => {
    const poly = (v: number): MapSpec => withLayer({ shape: { type: "poly", pts: [[0, 0], [v, 100], [500, 900]] } });
    const path = (v: number): MapSpec => withLayer({ shape: { type: "path", path: [[0, 0], [500, 900]], w: [100, v] } });
    for (const make of [poly, path]) {
      expect(accepts(make(1e7))).toBe(true);
      for (const bad of [1e7 * (1 + 1e-12), -1.1e7, NaN, Infinity]) expect(accepts(make(bad))).toBe(false);
    }
  });
});

// The paint grid is made apart from the map, on first read of weights.paint (buildPaint). The digests below were taken from the build that made the grid in the same loop as the weights (perf2 at 71964a0c).
// Layers that carry paint and one more effect (winter share, food, poison, mud, firm ground, cleared mud) stay in the simulation build and are painted too; paint-only layers are only painted.
describe("the paint grid", () => {
  const both = (extra: Partial<MapSpec["layers"][number]>, i: number): MapSpec["layers"][number] => ({ id: `both${i}`, shape: { type: "poly", pts: [[600 + 900 * i, 700], [1900 + 900 * i, 800], [1800 + 900 * i, 2400], [700 + 900 * i, 2300]] }, warp: 200, rough: 80, feather: 500, paint: { rgb: [10, 200, 90], alpha: 0.6 }, ...extra });
  const mixed: MapSpec = { ...small, name: "speed-both", layers: [...small.layers, ...[{ winterFood: 0.1 }, { food: 2.5 }, { poison: 3 }, { mud: { coverage: 1, scale: 500 } }, { firm: { coverage: 1, scale: 500 } }, { clearMud: true }].map(both)] };
  const wash = { id: "wash", shape: { type: "poly" as const, pts: [[900, 900], [4000, 800], [4200, 3000], [1000, 3200]] as [number, number][] }, warp: 300, rough: 100, paint: { rgb: [200, 100, 50] as [number, number, number], alpha: 0.5, patch: { scale: 400, lo: 0.3, hi: 0.7 } } };
  const washed: MapSpec = { ...small, name: "speed-wash", layers: [small.layers[0]!, wash, ...small.layers.slice(1), { ...wash, id: "wash2" }] };

  it("is the same bytes, with the weights, rock and ground, as the build that made it with them", { timeout: 120_000 }, () => {
    expect(digest(mixed)).toEqual(PINNED_MIXED);
    expect(digest(washed)).toEqual(PINNED_WASHED);
  });

  it("is made when first read and then kept, and the map build alone never paints", () => {
    let reads = 0;
    const counted: MapSpec = { ...small, name: "speed-counted", layers: [...small.layers, { ...wash, id: "counted", paint: { ...wash.paint, get rgb() { reads++; return [200, 100, 50] as [number, number, number]; } } }] };
    const w = buildMap(counted).weights;
    const afterBuild = reads;
    const a = w.paint!;
    expect(reads).toBeGreaterThan(afterBuild); // the read made it
    const afterRead = reads;
    expect(w.paint).toBe(a);
    expect(reads).toBe(afterRead);
    expect(Buffer.from(a).equals(Buffer.from(buildPaint(counted)!))).toBe(true);
  });

  it("is null for a map without painted layers", () => {
    const unpainted: MapSpec = { ...small, name: "speed-unpainted", layers: small.layers.map((l) => ({ ...l, paint: undefined })) };
    expect(buildMap(unpainted).weights.paint).toBeNull();
    expect(buildPaint(unpainted)).toBeNull();
  });
});
