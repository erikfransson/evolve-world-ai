import { MAP_CAP, TICK_SECONDS, liveMapScene, rockAt } from "../../src/typescript/scripts/landing/liveMap.ts";

const TICKS = Math.round(60 / TICK_SECONDS);

// Canvas stub that throws on a non-finite number or negative arc radius passed to a drawing call.
// Plain throws, because one vitest expect per number made the draws the slowest part of the suite.
function finiteCtx(): CanvasRenderingContext2D {
  const check = (...args: unknown[]): void => {
    for (const a of args) if (typeof a === "number" && !Number.isFinite(a)) throw new Error(`non-finite drawing value ${a}`);
  };
  const canvas = { width: 720, height: 450 };
  return new Proxy({}, { get: (_, k) => (k === "canvas" ? canvas : k === "createRadialGradient" || k === "createLinearGradient" ? (...a: unknown[]) => { check(...a); return { addColorStop: check }; } : k === "arc" ? (...a: unknown[]) => { check(...a); if (!((a[2] as number) >= 0)) throw new Error(`negative arc radius ${String(a[2])}`); } : check), set: (_, _k, v) => { check(v); return true; } }) as unknown as CanvasRenderingContext2D;
}

describe("liveMapScene", () => {
  it("keeps its creatures off rock and under the cap, with births and deaths, and stays finite", () => {
    const scene = liveMapScene(7);
    const ctx = finiteCtx();
    const start = scene.living();
    let low = Infinity;
    for (let t = 1; t <= 3 * TICKS; t++) {
      scene.step();
      expect(scene.living()).toBeLessThanOrEqual(MAP_CAP);
      low = Math.min(low, scene.living());
      if (t % 30 === 0) {
        for (const d of scene.dots()) expect(rockAt(d.x, d.y)).toBe(false);
        scene.draw(ctx);
      }
    }
    expect(start).toBeGreaterThan(150);
    expect(low).toBeGreaterThan(80); // the world never empties
    expect(scene.births).toBeGreaterThan(50);
    expect(scene.deaths).toBeGreaterThan(50);
  });

  it("paints each creature in its lineage colour, lighter with energy", () => {
    const scene = liveMapScene(5);
    for (let t = 0; t < 60; t++) scene.step();
    const fills: string[] = [];
    const strokes = new Set<string>();
    const ctx = new Proxy({}, { get: (_, k) => (k === "canvas" ? { width: 720, height: 450 } : () => undefined), set: (_, k, v) => { if (k === "fillStyle") fills.push(v as string); if (k === "strokeStyle") strokes.add(v as string); return true; } }) as unknown as CanvasRenderingContext2D;
    scene.draw(ctx);
    const colours = fills.filter((f) => /^hsl\(\d+(\.\d+)?, 80%, [\d.]+%\)$/.test(f));
    expect(colours.length).toBeGreaterThanOrEqual(scene.dots().length);
    expect([...strokes].filter((c) => /^hsl\([\d.]+, 90%, 82%\)$/.test(c)).length).toBeGreaterThan(3); // one per lineage
  });

  it("is deterministic per seed", () => {
    const a = liveMapScene(3);
    const b = liveMapScene(3);
    for (let t = 0; t < 600; t++) { a.step(); b.step(); }
    expect(a.births).toBe(b.births);
    expect(a.dots()).toEqual(b.dots());
  });
});
