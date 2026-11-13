import { liveConfig } from "../../server/src/config.ts";
import { MAP_DENSITY_MAX } from "../../src/typescript/src/sim/terrain.ts";
import { itemsPerDensity } from "../../src/typescript/src/sim/config.ts";
import { readFileSync } from "node:fs";
import { seasonFactor } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { parseFounders } from "../../src/typescript/src/live/founders.ts";
import { terrainOf } from "../../src/typescript/src/sim/terrain.ts";
import { BURN, GATE, LIVE_RULES, START_ENERGY_SHARE, STILL_UPKEEP, REGIMES, configFor, draw, buildWorld, placeGroups, playWorld, regimeGate, regimeOf } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";
import { HIT_FOOD } from "../../src/typescript/src/sim/types.ts";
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

  it("start energy is T x share x STILL_UPKEEP, so a still body dies at 0.33 to 0.42 T", () => {
    for (const r of REGIMES) for (let s = 1; s <= 20; s++) {
      const w = draw(r, s);
      const share = w.energy / STILL_UPKEEP / w.seconds;
      expect(share).toBeGreaterThanOrEqual(START_ENERGY_SHARE[0] - 0.005);
      expect(share).toBeLessThanOrEqual(START_ENERGY_SHARE[1] + 0.005);
    }
    expect(START_ENERGY_SHARE).toEqual([0.34, 0.41]);
  });

  it("regrown food over the episode matches the drawn rho (engine units, no recomputation of the formula)", () => {
    for (const r of REGIMES) for (const seed of [1, 2]) {
      const w = draw(r, seed);
      const config = configFor(w);
      const l = charger("ecosystem", 0);
      // one still body with plenty of energy and no start items: whatever stands at the end grew
      const eco = new Ecosystem(config, null, { cast: [{ species: 0, plan: l.plan, genome: l.genome, x: 5, y: 5, heading: 0, hue: 0, energy: 1e6 }], items: [] });
      for (let t = 0, n = Math.round(w.seconds / config.dt); t < n; t++) eco.step();
      const rho = ((w.food + eco.food) * 50) / (w.crowd * BURN * w.seconds);
      expect(Math.abs(rho / w.rho - 1)).toBeLessThan(0.06);
    }
  }, 60_000);

  it("SEASON_MEAN: the engine's season factor averages (1 + winterFood) / 2 over a year", () => {
    const eco = configFor(draw("season", 1)).eco;
    const year = eco.yearMinutes * 60;
    let sum = 0;
    const n = 5400;
    for (let k = 0; k < n; k++) sum += seasonFactor(eco, (k / n) * year);
    expect(sum / n).toBeCloseTo(0.7, 3);
  });

  it("brawl alone sets ramShare, and no other regime does", () => {
    expect(configFor(draw("brawl", 1)).eco.ramShare).toBe(0.5);
    for (const r of REGIMES) if (r !== "brawl") expect(configFor(draw(r, 1)).eco.ramShare).toBeUndefined();
  });

  it("regimeOf reaches all eight regimes in roughly equal shares", () => {
    const n = new Map<string, number>();
    for (let s = 0; s < 800; s++) n.set(regimeOf(s), (n.get(regimeOf(s)) ?? 0) + 1);
    expect(n.size).toBe(8);
    for (const c of n.values()) expect(c).toBeGreaterThan(60);
  });

  it("mire draws slow ground within the engine cap and the terrain exists", () => {
    for (let s = 1; s <= 10; s++) {
      const w = draw("mire", s);
      const d = configFor(w).world.slowDensity;
      expect(d).toBeGreaterThanOrEqual(0.25);
      expect(d).toBeLessThanOrEqual(MAP_DENSITY_MAX.slowDensity);
      expect(configFor(w).world.map).toBe("");
      const t = terrainOf(configFor(w));
      let slow = 0, n = 0;
      for (let x = 10; x < w.size[0]; x += 40) for (let y = 10; y < w.size[1]; y += 40, n++) if (t.valueAt(x, y) === -1) slow++;
      expect(slow / n).toBeGreaterThan(d * 0.4);
      expect(slow / n).toBeLessThan(d * 1.6);
    }
    const p = terrainOf(configFor(draw("plains", 1)));
    expect(p.valueAt(500, 500)).toBe(0);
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

  it("hub puts about 60% of the food in one central patch", () => {
    let share = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const w = draw("hub", seed);
      expect(w.items!.length).toBe(w.food + w.poison);
      const food = w.items!.filter((i) => i.kind === HIT_FOOD);
      const R = 0.25 * Math.min(...w.size);
      share += food.filter((i) => Math.hypot(i.x - w.size[0] / 2, i.y - w.size[1] / 2) <= R).length / food.length / 10;
    }
    expect(share).toBeGreaterThan(0.58);
    expect(share).toBeLessThan(0.75);
  });

  it("plains passes the gate with the shipped founders", () => {
    const founders = parseFounders(JSON.parse(readFileSync(new URL("../../src/typescript/public/live-founders.json", import.meta.url), "utf8"))).map((f) => ({ plan: f.plan, genome: f.genome }));
    const row = regimeGate("plains", founders, [1, 2, 3, 4, 5, 6, 7, 8]);
    expect(row.still).toBeLessThan(GATE.probeMax);
    expect(row.straight).toBeLessThan(GATE.probeMax);
    expect(row.foundersDead).toBeGreaterThanOrEqual(GATE.deadMin);
    expect(row.foundersDead).toBeLessThanOrEqual(GATE.deadMax);
    expect(row.pass).toBe(true);
    expect(playWorld(draw("plains", 1), [charger("ecosystem", 0)]).dead).toBe(1);
  }, 60_000);
});
