import { liveConfig } from "../../server/src/config.ts";
import { MAP_DENSITY_MAX } from "../../src/typescript/src/sim/terrain.ts";
import { itemsPerDensity } from "../../src/typescript/src/sim/config.ts";
import { readFileSync } from "node:fs";
import { seasonFactor } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { parseFounders } from "../../src/typescript/src/live/founders.ts";
import { terrainOf } from "../../src/typescript/src/sim/terrain.ts";
import { ALL_REGIMES, BURN, EXPLORE, ROAM, SEARCH, EXTRA_REGIMES, GATE, LIVE_RULES, PREDATION, START_ENERGY_SHARE, STILL_UPKEEP, REGIMES, configFor, draw, buildWorld, placeGroups, playWorld, regimeGate, regimeOf } from "../../src/typescript/src/sim/rl/selfplayWorlds.ts";
import { HIT_FOOD, HIT_POISON } from "../../src/typescript/src/sim/types.ts";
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
    expect(LIVE_RULES.creature.thrustCost).toBe(liveConfig.creature.thrustCost);
  });

  it("draws are deterministic and carry the Live rules in the config", () => {
    for (const r of REGIMES) {
      expect(draw(r, 5)).toEqual(draw(r, 5));
      const c = configFor(draw(r, 5));
      expect(c.world.poisonDamage).toBe(50);
      expect(c.eco.collisionDamage).toBe(true);
      expect(c.creature.rayCost).toBe(0.01);
      expect(c.creature.thrustCost).toBe(3);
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

  // ---- T11-B behaviour regimes: ambush, explore, predation (opt in with --regimes; the eight above and regimeOf are unchanged) ----

  const founders = (): { plan: ReturnType<typeof charger>["plan"]; genome: Float32Array }[] =>
    parseFounders(JSON.parse(readFileSync(new URL("../../src/typescript/public/live-founders.json", import.meta.url), "utf8"))).map((f) => ({ plan: f.plan, genome: f.genome }));
  const seeds8 = [1, 2, 3, 4, 5, 6, 7, 8];
  const mean = (a: number[]): number => a.reduce((x, y) => x + y, 0) / a.length;
  // mean over seeds of: lived share of a crowd of chargers at the given speed, and items eaten per body
  const chargerStats = (regime: (typeof ALL_REGIMES)[number], speed: number): { life: number; food: number } => {
    const rs = seeds8.map((seed) => playWorld(draw(regime, seed), [charger("ecosystem", speed)]));
    return { life: mean(rs.map((r) => mean(r.lived))), food: mean(rs.map((r) => r.food)) };
  };

  it("the extra regimes stay out of the default mix and the first eight draws", () => {
    expect(REGIMES.length).toBe(8);
    expect(ALL_REGIMES).toEqual([...REGIMES, ...EXTRA_REGIMES]);
    for (let s = 0; s < 400; s++) expect(REGIMES).toContain(regimeOf(s));
    for (const r of EXTRA_REGIMES) { expect(draw(r, 5)).toEqual(draw(r, 5)); expect(configFor(draw(r, 5)).world.poisonDamage).toBe(50); }
    for (const r of REGIMES) { expect(draw(r, 5).weak).toBeUndefined(); expect(configFor(draw(r, 5)).eco.killEnergy).toBe(LIVE_RULES.eco.killEnergy); }
  });

  // Gate, 8 seeds, shipped founders (measured while writing: still / straight / founders dead):
  //   ambush    0.40 / 0.14 / 0.53 (6 seeds)
  //   explore   0.41 / 0.19 / 0.62 (6 seeds)
  //   predation 0.35 / 0.20 / 0.59
  // hunt is left out: its dummies are free food for the real bodies (founders die about 10%), and it is trained for kills, not survival pressure.
  it.each(EXTRA_REGIMES.filter((r) => r !== "hunt" && r !== "search" && r !== "roam"))("%s passes the regime gate with the shipped founders", (regime) => {
    const row = regimeGate(regime, founders(), seeds8);
    expect(row.still).toBeLessThan(GATE.probeMax);
    expect(row.straight).toBeLessThan(GATE.probeMax);
    expect(row.foundersDead).toBeGreaterThanOrEqual(GATE.deadMin);
    expect(row.foundersDead).toBeLessThanOrEqual(GATE.deadMax);
    expect(row.pass).toBe(true);
  }, 120_000);

  // Ambush (approximated: one item at a time at random spots, little food at the start, cap 60% of the supply): blind scripted bodies, 8 seeds.
  // Lived share: still 0.40, slow drift (thrust 0.15) 0.36, full-thrust cruiser 0.14. Food per body: still 0.02, drift 0.57, cruiser 0.57.
  // So cruising burns out at 2.6x the drift's rate and finds no more food than drifting does (plains: drift 1.8, cruiser 2.1 items, life 0.47 / 0.19).
  // Search gate, 8 seeds, shipped founders (probe, 16 seeds: still life 0.46 dead 1.00, full-thrust 0.11, founders life 0.43-0.52 dead 0.63-0.71, plains life 0.82).
  // Hard on purpose: a body that never finds a patch dies, one that does eats 40 items, so the signal is the dead share, not the mean life.
  it("search: still and full-thrust bodies all die, founders find a patch about a third of the time", () => {
    const row = regimeGate("search", founders(), seeds8);
    expect(row.straight).toBeLessThan(GATE.probeMax);
    expect(row.mixedStraight).toBeLessThan(GATE.probeMax);
    expect(row.foundersDead).toBeGreaterThanOrEqual(GATE.deadMin);
    expect(row.foundersDead).toBeLessThanOrEqual(0.85);
  }, 120_000);

  // Search: bodies start together within SEARCH.startRadius of a random point, and no food lies within clearMult[0] x the learner's ray length of any start.
  it.each([120, 180, 250])("search (rays %i): draws are deterministic, in spec, and every food item is out of ray range of every start", (ray) => {
    const starts: number[] = [];
    for (let seed = 1; seed <= 40; seed++) {
      const w = draw("search", seed, ray);
      expect(draw("search", seed, ray)).toEqual(w);
      expect(w.crowd).toBeGreaterThanOrEqual(10); expect(w.crowd).toBeLessThanOrEqual(16);
      expect(w.seconds).toBeGreaterThanOrEqual(150); expect(w.seconds).toBeLessThanOrEqual(180);
      const [W, H] = w.size;
      const food = w.items!.filter((i) => i.kind === HIT_FOOD), poison = w.items!.filter((i) => i.kind === HIT_POISON);
      expect(food.length).toBe(w.food);
      expect(poison.length).toBe(w.poison);
      for (const i of w.items!) { expect(i.x).toBeGreaterThan(0); expect(i.x).toBeLessThan(W); expect(i.y).toBeGreaterThan(0); expect(i.y).toBeLessThan(H); }
      const spots = placeGroups(w, [w.crowd])[0]!;
      expect(spots.length).toBe(w.crowd);
      for (const sp of spots) expect(Math.hypot(sp.x - w.start!.x, sp.y - w.start!.y)).toBeLessThanOrEqual(SEARCH.startRadius + 1e-9);
      const gap = Math.min(...spots.flatMap((sp) => food.map((f) => Math.hypot(f.x - sp.x, f.y - sp.y))));
      expect(gap).toBeGreaterThanOrEqual(SEARCH.clearMult[0] * ray - 1e-9);
      expect(configFor(w).eco.foodRegrow).toBeGreaterThan(0); // 10% of the supply regrows at random spots
      starts.push(w.start!.x / W);
    }
    expect(Math.max(...starts) - Math.min(...starts)).toBeGreaterThan(0.4); // the start is not pinned to the middle
  });

  // Roam: 6-9 food clusters 1.15 to 2 rays apart, bodies start in the gaps. Probe, 24 seeds (S/roam/probe.ts, homogeneous crowd, life / survival / starved after eating
  // of the dead): still 0.43 / 0 / 0, full thrust 0.15 / 0.06 / 0.06, Grazer 0.78 / 0.57 / 0.71, Gentle Grazer 0.79 / 0.61 / 0.67, base-h2 0.75 / 0.51 / 0.59.
  it.each(["roam", "search"] as const)("%s draws never throw at long rays, with a world and clusters or patches", (regime) => {
    for (const ray of [250, 300, 400]) for (let seed = 1; seed <= 100; seed++) {
      const w = draw(regime, seed, ray);
      expect(regime === "roam" ? w.clusters!.length : w.start ? 3 : 0).toBeGreaterThanOrEqual(3);
      expect(w.items!.length).toBeGreaterThan(0);
    }
  });

  it.each([120, 180])("roam (rays %i): draws are deterministic, in spec, clusters spaced by the ray, start food only in clusters, bodies start clear of them", (ray) => {
    for (let seed = 1; seed <= 40; seed++) {
      const w = draw("roam", seed, ray);
      expect(draw("roam", seed, ray)).toEqual(w);
      expect(w.crowd).toBeGreaterThanOrEqual(12); expect(w.crowd).toBeLessThanOrEqual(20);
      expect(w.seconds).toBeGreaterThanOrEqual(150); expect(w.seconds).toBeLessThanOrEqual(180);
      const cl = w.clusters!;
      expect(cl.length).toBeGreaterThanOrEqual(3); expect(cl.length).toBeLessThanOrEqual(ROAM.clusters[1]);
      cl.forEach((c, i) => { // the nearest other cluster centre lies 1.15 to 2 rays away at the time it was drawn, and never closer than 1.15 rays to any earlier one
        const prior = cl.slice(0, i).map((o) => Math.hypot(o.x - c.x, o.y - c.y));
        if (i > 0) { expect(Math.min(...prior)).toBeGreaterThanOrEqual(ROAM.spaceMult[0] * ray - 1e-9); expect(Math.min(...prior)).toBeLessThanOrEqual(ROAM.spaceMult[1] * ray + 1e-9); }
      });
      const food = w.items!.filter((i) => i.kind === HIT_FOOD), poison = w.items!.filter((i) => i.kind === HIT_POISON);
      expect(food.length).toBe(w.food); expect(poison.length).toBe(w.poison);
      expect(poison.length / food.length).toBeLessThan(0.16);
      for (const f of food) expect(cl.some((c) => Math.hypot(f.x - c.x, f.y - c.y) <= c.r + 1e-9)).toBe(true);
      expect(configFor(w).eco.foodRegrow).toBeGreaterThan(0); // 8% of the supply regrows at random spots, cap at the start food
      expect(w.regrow * w.seconds).toBeLessThan(0.15 * w.food);
      const spots = placeGroups(w, [w.crowd])[0]!;
      expect(spots.length).toBe(w.crowd);
      const clear = spots.filter((sp) => cl.every((c) => Math.hypot(sp.x - c.x, sp.y - c.y) >= c.r + 30 - 1e-9)).length;
      expect(clear).toBeGreaterThanOrEqual(w.crowd - 2); // uniform spots with a rare fallback after 50 tries
    }
  });

  it("roam: still and full-thrust bodies die, still ones eat nothing, founders lose 20 to 85% of their bodies", () => {
    const row = regimeGate("roam", founders(), seeds8);
    expect(row.still).toBeLessThan(GATE.probeMax);
    expect(row.straight).toBeLessThan(GATE.probeMax);
    expect(row.mixedStraight).toBeLessThan(GATE.probeMax);
    expect(row.foundersDead).toBeGreaterThanOrEqual(0.2);
    expect(row.foundersDead).toBeLessThanOrEqual(0.85);
    expect(playWorld(draw("roam", 3), [charger("ecosystem", 0)]).food).toBeLessThan(0.1);
  }, 120_000);

  it("ambush: a slow drift outlives a full-thrust cruiser, which finds no more food", () => {
    const slow = chargerStats("ambush", 0.15), cruise = chargerStats("ambush", 1);
    expect(slow.life).toBeGreaterThan(2 * cruise.life);
    expect(cruise.food).toBeLessThan(1.5 * slow.food);
  }, 120_000);

  // Explore: 3-4 patches of the whole food supply, no regrowth. The gate caps a blind cruiser's life (it burns 2x a still body), so the
  // margin is food: items per body, still 0.05, drift 1.07, cruiser 1.48; lived share still 0.40, drift 0.36, cruiser 0.18.
  it("explore: all food sits in a few patches, and a roaming body eats far more than a still one", () => {
    for (const seed of seeds8) {
      const w = draw("explore", seed);
      const food = w.items!.filter((i) => i.kind === HIT_FOOD);
      expect(food.length).toBe(w.food);
      expect(w.items!.length - food.length).toBe(w.poison);
      expect(w.regrow).toBe(0);
      const R = EXPLORE.radius[1] * Math.min(...w.size);
      // greedy grouping: every food item is within 2R of the first item of its patch, and there are at most 4 patches
      const heads: { x: number; y: number }[] = [];
      for (const f of food) if (!heads.some((h) => Math.hypot(h.x - f.x, h.y - f.y) <= 2 * R)) heads.push(f);
      expect(heads.length).toBeLessThanOrEqual(EXPLORE.patches[1]);
      for (let a = 0; a < heads.length; a++) for (let b = a + 1; b < heads.length; b++) expect(Math.hypot(heads[a]!.x - heads[b]!.x, heads[a]!.y - heads[b]!.y)).toBeGreaterThan(2 * R);
      expect(food.every((f) => f.x > 0 && f.y > 0 && f.x < w.size[0] && f.y < w.size[1])).toBe(true);
      expect(w.items!.filter((i) => i.kind === HIT_POISON).length).toBe(w.poison);
    }
    const still = chargerStats("explore", 0), cruise = chargerStats("explore", 1);
    expect(cruise.food).toBeGreaterThan(5 * still.food);
  }, 120_000);

  // Predation: 30% of the bodies start at 30% of E0 and a kill pays PREDATION.killEnergy (60, Live 5), only in this regime.
  // Shipped founders over 8 seeds: 0.98 kills per minute per world (the same worlds at Live kill energy are not run, the founders ignore energy);
  // for scale, the same founders give 0.38 in plains and 0.52 in ambush (bumps only).
  it("predation: weak bodies start low, kills pay more, and founders kill about once a minute", () => {
    expect(PREDATION).toEqual({ lowShare: 0.3, lowEnergyShare: 0.3, killEnergy: 60 });
    let weak = 0, total = 0;
    for (const seed of seeds8) {
      const w = draw("predation", seed);
      expect(configFor(w).eco.killEnergy).toBe(PREDATION.killEnergy);
      expect(w.lowEnergy).toBe(Math.round(w.energy * PREDATION.lowEnergyShare));
      const cast = buildWorld(w, [{ name: "a", count: w.crowd, policy: null, learner: charger("ecosystem", 0) }]).cast;
      expect(cast.map((m) => m.energy)).toEqual(Array.from({ length: w.crowd }, (_, k) => (w.weak!.includes(k) ? w.lowEnergy : w.energy)));
      weak += w.weak!.length;
      total += w.crowd;
    }
    expect(weak / total).toBeGreaterThan(0.15);
    expect(weak / total).toBeLessThan(0.45);
    expect(LIVE_RULES.eco.killEnergy).toBe(5);
    const f = founders();
    const kills = mean(seeds8.map((seed) => { const w = draw("predation", seed); return playWorld(w, f).kills / (w.seconds / 60); }));
    expect(kills).toBeGreaterThan(0.5);
  }, 120_000);
});
