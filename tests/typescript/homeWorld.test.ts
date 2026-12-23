import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MAP_H, MAP_W, REALMS } from "../../src/typescript/src/homepage/atlas.ts";
import { tone } from "../../src/typescript/src/homepage/ground.ts";
import { Life, WORLD_H, WORLD_W, untrained } from "../../src/typescript/src/homepage/life.ts";
import { parseFounders } from "../../src/typescript/src/live/founders.ts";
import { CLOCK } from "../../src/typescript/src/sim/maps/clock.ts";

const founders = parseFounders(JSON.parse(readFileSync(resolve(process.cwd(), "public/live-founders.json"), "utf8")));

describe("the homepage's map and small world", () => {
  it("names the realms where the Live map has them", () => {
    for (const r of REALMS) {
      const real = CLOCK.regions!.find((x) => x.title === r.name)!;
      expect(Math.hypot((real.x / 60000) * MAP_W - r.x, (real.y / 37500) * MAP_H - r.y)).toBeLessThan(2);
      expect(real.hue).toBe(r.hue);
    }
  });

  it("keeps its small world alive, and always has a living creature to follow", () => {
    const life = new Life(founders);
    life.settle();
    const ids = new Set<number>();
    for (let s = 0; s < 120; s++) {
      life.advance(0.1);
      const m = life.followed!;
      expect(life.eco.get(m.id)).toBe(m);
      ids.add(m.id);
      if (s % 40 === 39) life.follow(life.pick());
    }
    expect(ids.size).toBeGreaterThan(2);
    expect(life.eco.population).toBeGreaterThan(20);
    expect(life.familyOf(life.followed!)).not.toBe("");
  });

  it("still has creatures to show without the founders file, also after all have died", () => {
    const life = new Life(untrained());
    life.settle();
    for (let s = 0; s < 600; s++) {
      life.advance(0.1);
      expect(life.followed).toBeDefined();
    }
    const { eco } = life;
    for (const m of eco.members) m.creature.state.energy = 0;
    life.advance(0.2);
    expect(life.eco).not.toBe(eco);
    expect(life.eco.population).toBeGreaterThan(20);
    expect(life.followed).toBeDefined();
  });

  it("draws a creature between its places at two ticks, never outside the world", () => {
    const life = new Life(founders);
    life.settle();
    const at = { x: 0, y: 0, heading: 0 };
    let last = { ...life.pose(life.followed!, at) };
    for (let i = 0; i < 60; i++) {
      const id = life.followed!.id;
      life.advance(1 / 120);
      if (life.followed!.id !== id) break;
      life.pose(life.followed!, at);
      expect(Math.hypot(at.x - last.x, at.y - last.y)).toBeLessThan(4); // no jumps between frames
      expect(at.x >= 0 && at.y >= 0 && at.x <= WORLD_W && at.y <= WORLD_H).toBe(true);
      last = { ...at };
    }
  });

  it("keeps the sea of its map dark and gives a bright realm more colour", () => {
    const px = new Uint8ClampedArray([35, 48, 52, 255, 130, 110, 40, 255]);
    tone(px);
    const [r, g, b, , rr, rg, rb] = px as unknown as number[];
    expect(Math.max(r!, g!, b!)).toBeLessThan(60);
    expect(rr! - rb!).toBeGreaterThan(100); // it was 90
    expect(rg!).toBeGreaterThan(rb!);
  });
});
