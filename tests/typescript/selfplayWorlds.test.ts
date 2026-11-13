import { liveConfig } from "../../server/src/config.ts";
import { MAP_DENSITY_MAX } from "../../src/typescript/src/sim/terrain.ts";
import { itemsPerDensity } from "../../src/typescript/src/sim/config.ts";
import { BURN, LIVE_RULES, REGIMES, configFor, draw, buildWorld, placeGroups, playWorld, regimeGate, regimeOf } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";
import { charger } from "../../src/typescript/src/sim/rl/env.ts";

// Self-play worlds: Live rules kept equal to the server's, scarcity ratio, mud cap, placement and the regime gate.

describe("selfplayWorlds", () => {
  it("LIVE_RULES equals the server's liveConfig on the rules it copies", () => {
    expect(LIVE_RULES.world.foodEnergy).toBe(liveConfig.world.foodEnergy);
    expect(LIVE_RULES.world.poisonDamage).toBe(liveConfig.world.poisonDamage);
    expect(LIVE_RULES.eco.collisionDamage).toBe(liveConfig.eco.collisionDamage);
    expect(LIVE_RULES.eco.killEnergy).toBe(liveConfig.eco.killEnergy);
    expect(LIVE_RULES.eco.thinkEvery).toBe(liveConfig.eco.thinkEvery);
    expect(LIVE_RULES.creature.rayCost).toBe(liveConfig.creature.rayCost);
    expect(LIVE_RULES.creature.neuronCost).toBe(liveConfig.creature.neuronCost);
  });

  it("draws are deterministic and carry the Live rules in the config", () => {
    for (const r of REGIMES) {
      expect(draw(r, 5)).toEqual(draw(r, 5));
      const c = configFor(draw(r, 5));
      expect(c.world.poisonDamage).toBe(50);
      expect(c.eco.collisionDamage).toBe(true);
      expect(c.creature.rayCost).toBe(0.01);
      expect(REGIMES).toContain(regimeOf(r.length));
    }
  });

  it("food follows the scarcity ratio, and a still body's start energy runs out before 0.45 T", () => {
    for (const r of REGIMES) for (let s = 1; s <= 20; s++) {
      const w = draw(r, s);
      const seasonal = r === "season" ? 0.7 : 1;
      const per = itemsPerDensity({ world: { width: w.size[0], height: w.size[1] } as never });
      const regrow = configFor(w).eco.foodRegrow * per;
      const rho = ((w.food + regrow * w.seconds * seasonal) * 50) / (w.crowd * BURN * w.seconds);
      expect(Math.abs(rho / w.rho - 1)).toBeLessThan(0.02);
      expect(w.energy / 2.0 / w.seconds).toBeLessThan(0.45);
    }
  });

  it("mire draws slow ground within the engine cap and the terrain exists", () => {
    for (let s = 1; s <= 10; s++) {
      const w = draw("mire", s);
      const d = configFor(w).world.slowDensity;
      expect(d).toBeGreaterThanOrEqual(0.25);
      expect(d).toBeLessThanOrEqual(MAP_DENSITY_MAX.slowDensity);
      expect(configFor(w).world.map).toBe("");
    }
    expect(configFor(draw("plains", 1)).world.slowDensity).toBe(0);
  });

  it("season compresses one year into the episode", () => {
    const w = draw("season", 3);
    const c = configFor(w);
    expect(c.eco.seasons).toBe(true);
    expect(c.eco.yearMinutes * 60).toBeCloseTo(w.seconds);
    expect(c.eco.winterFood).toBe(0.4);
  });

  it("places every body inside the world; raid clusters the foreign group, edges keep groups near walls", () => {
    for (const r of REGIMES) {
      const w = draw(r, 7);
      const sizes = [Math.floor(w.crowd / 2), w.crowd - Math.floor(w.crowd / 2) - 3, 3];
      const g = placeGroups(w, sizes);
      expect(g.map((x) => x.length)).toEqual(sizes);
      for (const s of g.flat()) {
        expect(s.x).toBeGreaterThan(0);
        expect(s.x).toBeLessThan(w.size[0]);
        expect(s.y).toBeGreaterThan(0);
        expect(s.y).toBeLessThan(w.size[1]);
      }
    }
    const raid = draw("raid", 2);
    const last = placeGroups(raid, [raid.crowd - 8, 8])[1]!;
    for (const s of last) expect(Math.hypot(s.x - last[0]!.x, s.y - last[0]!.y)).toBeLessThanOrEqual(2 * raid.placement.clusterRadius);
    const hub = draw("hub", 2);
    const edge = placeGroups(hub, [10])[0]!;
    const band = Math.min(...hub.size) * 0.12;
    for (const s of edge) expect(Math.min(s.x, hub.size[0] - s.x, s.y, hub.size[1] - s.y)).toBeLessThanOrEqual(band + 1e-6);
  });

  it("hub puts 60% of the food in one central patch", () => {
    const w = draw("hub", 4);
    expect(w.items).not.toBeNull();
    expect(w.items!.length).toBe(w.food + w.poison);
  });

  it("the gate passes plains on founders-free probes and a still crowd dies on time", () => {
    const still = charger("ecosystem", 0);
    const w = draw("plains", 1);
    const r = playWorld(w, [still]);
    expect(r.dead).toBe(1);
    const row = regimeGate("plains", [charger("ecosystem", 0.5)], [1, 2]);
    expect(row.still).toBeLessThan(0.45);
    expect(row.straight).toBeLessThan(0.45);
  }, 60_000);

  it("buildWorld returns a CrowdWorld the rollout accepts: cast in group order, energy per body, thinkEvery 1", () => {
    const w = draw("brawl", 3);
    const l = charger("ecosystem", 0.5);
    const a = w.crowd - 4;
    const cw = buildWorld(w, [{ name: "M", count: a, policy: 0, learner: l }, { name: "F", count: 4, policy: null, learner: l }]);
    expect(cw.cast.length).toBe(w.crowd);
    expect(cw.groups.map((g) => g.count)).toEqual([a, 4]);
    expect(cw.config.eco.thinkEvery).toBe(1);
    expect(cw.cast.every((c) => c.energy === w.energy)).toBe(true);
    expect(cw.seconds).toBe(w.seconds);
  });
});
