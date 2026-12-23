// @vitest-environment happy-dom
import { mount } from "../../src/typescript/src/homepage/c/index.ts";
import { ISSUES, REPO } from "../../src/typescript/src/homepage/shared/content.ts";
import { readout } from "../../src/typescript/src/homepage/c/hero.ts";
import brains from "../../src/typescript/src/homepage/c/brains.json";
import { FOUNDERS, untrained } from "../../src/typescript/src/homepage/c/founders.ts";
import { Room } from "../../src/typescript/src/homepage/c/room.ts";
import { cornerWalls, maskWall, rectWall } from "../../src/typescript/src/homepage/c/walls.ts";
import { HIT_FOOD, HIT_WALL } from "../../src/typescript/src/sim/types.ts";
import { foundersFile, homeStage } from "./homeStage.ts";

const box = { x: 300, y: 200, w: 200, h: 120 };
const options = { width: 900, height: 600, walls: rectWall(0, box.x, box.y, box.w, box.h, 10), founders: FOUNDERS, population: 6, maxPopulation: 10, food: 16, maxFood: 40, seed: 3 };
const inBox = (x: number, y: number, m: number): boolean => x > box.x - m && x < box.x + box.w + m && y > box.y - m && y < box.y + box.h + m;

describe("Playground page", () => {
  it("links the author's pages too, and its buttons are harmless before the room is there", () => {
    homeStage({ inView: false });
    const root = document.createElement("div");
    document.body.append(root);
    const unmount = mount(root);
    const links = [...root.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    for (const href of [ISSUES, REPO, "#worlds"]) expect(links).toContain(href);
    expect(root.querySelector("h1")!.getAttribute("aria-label")).toBe("Evolve World");
    root.querySelectorAll("button").forEach((b) => b.click());
    unmount();
    root.remove();
  });
});

describe("Playground room", () => {
  it("creatures sense the page's walls and never enter them, and eat what they find", () => {
    const room = new Room(options);
    let sawWall = false;
    let eaten = 0;
    for (let t = 0; t < 900; t++) {
      room.step();
      for (const m of room.members) {
        const { state, rays } = m.creature;
        expect(inBox(state.x, state.y, 10)).toBe(false); // radius 12, less the scallops of the edge
        if (inBox(state.x, state.y, 100)) sawWall ||= rays.some((r) => r.kind === HIT_WALL);
      }
      eaten += room.effects.filter((e) => e.kind === "eat" && e.at === room.tick).length;
    }
    expect(sawWall).toBe(true);
    expect(eaten).toBeGreaterThan(20);
  });

  it("holds its limits however much a visitor feeds it", () => {
    const room = new Room(options);
    for (let t = 0; t < 1200; t++) {
      for (let k = 0; k < 5; k++) room.dropFood(-50 + ((t * 37 + k * 211) % 1000), (t * 53 + k * 97) % 700);
      room.step();
      expect(room.members.length).toBeLessThanOrEqual(options.maxPopulation);
      expect(room.foodCount()).toBeLessThanOrEqual(options.maxFood);
      expect(room.effects.length).toBeLessThanOrEqual(48);
      expect(room.bumps.length).toBeLessThanOrEqual(16);
    }
    expect(room.births).toBeGreaterThan(0);
    for (let i = 0; i < room.world.count; i++) if (room.world.kinds[i] === HIT_FOOD) expect(inBox(room.world.xs[i]!, room.world.ys[i]!, 0)).toBe(false);
  });

  it("nothing starts inside a wall", () => {
    const walls = rectWall(0, 60, 60, 780, 440, 10); // nearly the whole room
    const room = new Room({ ...options, walls, population: 10 });
    room.dropFood(450, 280);
    const inside = (x: number, y: number): boolean => x > 60 && x < 840 && y > 60 && y < 500;
    for (const { creature: { state } } of room.members) expect(inside(state.x, state.y)).toBe(false);
    for (let i = 0; i < room.world.count; i++) if (room.world.kinds[i] === HIT_FOOD) expect(inside(room.world.xs[i]!, room.world.ys[i]!)).toBe(false);
  });

  it("a resize keeps the creatures and puts them clear of the new walls", () => {
    const room = new Room(options);
    for (let t = 0; t < 100; t++) room.step();
    const before = room.members.map((m) => m.creature.brain.genome.slice());
    room.resize(400, 700, cornerWalls(-1, 400, 700, 120));
    expect(room.members.map((m) => m.creature.brain.genome.slice())).toEqual(before);
    for (let t = 0; t < 300; t++) room.step();
    for (const { creature: { state: s } } of room.members) {
      expect(s.x > 0 && s.x < 400 && s.y > 0 && s.y < 700).toBe(true);
      const dx = Math.max(120 - s.x, 0, s.x - 280);
      const dy = Math.max(120 - s.y, 0, s.y - 580);
      if (dx > 0 && dy > 0) expect(Math.hypot(dx, dy)).toBeLessThan(120);
    }
  });

  it("its brains are those of the founders file", () => {
    const { founders } = foundersFile as { founders: { name: string }[] };
    for (const { name, plan, genome } of brains) expect(founders.find((f) => f.name === name)).toMatchObject({ plan, genome });
  });

  it("the trained brain eats more than a random one in the same room", () => {
    const eaten = (f: (typeof FOUNDERS)[number]): number => {
      let n = 0;
      for (const seed of [40, 41, 42]) {
        const room = new Room({ width: 330, height: 206, walls: [], founders: [f], population: 1, maxPopulation: 1, food: 12, maxFood: 12, seed });
        for (let t = 0; t < 1300; t++) room.step();
        n += room.members[0]!.eaten;
      }
      return n;
    };
    expect(eaten(FOUNDERS[0]!)).toBeGreaterThan(2 * eaten(untrained(FOUNDERS[0]!, 100)));
  });

  it("covers a letter shape with discs and fills its holes", () => {
    const n = 40;
    const ring = Uint8Array.from({ length: n * n }, (_, i) => { const d = Math.hypot((i % n) - 19.5, Math.floor(i / n) - 19.5); return d < 18 && d > 9 ? 1 : 0; });
    const discs = maskWall(4, ring, n, n, 100, 100, 2);
    expect(discs.length).toBeLessThan(120);
    expect(discs.every((d) => d.owner === 4)).toBe(true);
    const solid = (x: number, y: number): boolean => discs.some((d) => Math.hypot(d.x - x, d.y - y) <= d.r + 2);
    expect(solid(140, 140)).toBe(true); // the hole
    expect(solid(140, 108)).toBe(true);
    expect(solid(103, 103)).toBe(false); // the corner outside the ring
  });

  it("says in words what the rays report", () => {
    const room = new Room({ ...options, walls: [], population: 1, food: 0 });
    const m = room.members[0]!;
    const s = m.creature.state;
    expect(readout(m)).not.toMatch(/^food/);
    const a = s.heading + m.creature.rayOffsets[3]!; // the fourth of eight rays, just left of the middle
    room.dropFood(s.x + 60 * Math.cos(a), s.y + 60 * Math.sin(a));
    room.look();
    expect(readout(m)).toBe("food, ahead");
  });
});
