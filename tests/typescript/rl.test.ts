import { genomeLength, layerSizes } from "../../src/typescript/src/sim/brain.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { BLANK_ENV, castFor, checkEnv, envConfig, isRam, RAM_MIN_ENERGY, randomLearner, runEpisode } from "../../src/typescript/src/sim/rl/env.ts";
import { recordEpisode } from "../../src/typescript/src/sim/rl/recording.ts";
import { wasmAvailable } from "../../src/typescript/src/sim/wasm/loader.ts";
import { creatureFile, parseCreatureFile } from "../../src/typescript/src/sim/rl/creatureFile.ts";
import type { EnvSpec } from "../../src/typescript/src/sim/rl/env.ts";
import { ENVS, ENV_GROUPS, MAX_POISON_COST, RECOMMENDED_MIX, envById, groupOf } from "../../src/typescript/src/sim/rl/envs.ts";
import { DESIGN_PANEL } from "../../src/typescript/src/sim/rl/designPanel.ts";
import { OUT_THRUST } from "../../src/typescript/src/sim/sensors.ts";
import { placeLayout } from "../../src/typescript/src/sim/rl/layouts.ts";
import { Es, centredRanks, standardise } from "../../src/typescript/src/sim/rl/es.ts";
import { parseLibrary, serialiseLearner } from "../../src/typescript/src/sim/rl/library.ts";
import { testRng } from "./helpers.ts";
import { HIT_FOOD, HIT_POISON } from "../../src/typescript/src/sim/types.ts";

describe("centredRanks", () => {
  it("maps ranks to [-0.5, 0.5] and shares ties", () => {
    expect(centredRanks([10, -3, 7])).toEqual([0.5, -0.5, 0]);
    expect(centredRanks([1, 1, 2, 0])).toEqual([0, 0, 0.5, -0.5]);
  });
});

describe("standardise", () => {
  it("gives mean 0 and std 1, and zeros for equal rewards", () => {
    const z = standardise([1, 2, 3, 6]);
    expect(z.reduce((a, b) => a + b, 0)).toBeCloseTo(0, 12);
    expect(Math.sqrt(z.reduce((a, b) => a + b * b, 0) / z.length)).toBeCloseTo(1, 12);
    expect(standardise([4, 4, 4])).toEqual([0, 0, 0]);
  });
});

describe("Es", () => {
  it("climbs a smooth reward towards its peak", () => {
    const target = Float32Array.from({ length: 20 }, (_, i) => Math.sin(i));
    const dist = (x: Float32Array): number => Math.hypot(...x.map((v, i) => v - target[i]!));
    const es = new Es(new Float32Array(20), { pairs: 12, sigma: 0.1, lr: 0.05, decay: 0 });
    const rng = testRng(3);
    const before = dist(es.theta);
    for (let k = 0; k < 150; k++) es.tell(es.ask(rng).map((g) => -dist(g)));
    expect(dist(es.theta)).toBeLessThan(0.3 * before);
  });

  it("prepare draws the next step's noise ahead with identical candidates", () => {
    const a = new Es(new Float32Array(6), { pairs: 3 });
    const b = new Es(new Float32Array(6), { pairs: 3 });
    const ra = testRng(5);
    const rb = testRng(5);
    for (let k = 0; k < 3; k++) {
      const ca = a.ask(ra);
      const cb = b.ask(rb);
      b.prepare(rb); // while the episodes would run
      const r = ca.map((_, i) => Math.sin(i + k));
      a.tell(r);
      b.tell(r);
      expect(cb).toEqual(ca);
      expect(b.theta).toEqual(a.theta);
    }
    expect(b.ask(rb)).toEqual(a.ask(ra)); // consumes the prepared noise
  });

  it("rejects a reward list of the wrong length", () => {
    const es = new Es(new Float32Array(4), { pairs: 2 });
    es.ask(testRng(1));
    expect(() => es.tell([1, 2, 3])).toThrow(/expected 4/);
  });
});

describe("RL envs", () => {
  it("have unique ids, a learner species of their world and rivals of it", () => {
    expect(new Set(ENVS.map((e) => e.id)).size).toBe(ENVS.length);
    for (const env of ENVS) {
      const species = env.world === "hunt" ? 2 : 1;
      expect(env.role).toBeLessThan(species);
      for (const r of env.rivals) expect(r.species).toBeLessThan(species);
    }
  });

  it("build a birthless world with the env's items and creatures", () => {
    const env = envById("rivals")!;
    const config = envConfig(env, 5);
    const learner = randomLearner(env, 2);
    const eco = new Ecosystem(config, null, { cast: castFor(env, config, learner, 5, null, {}) });
    expect([eco.food, eco.poison, eco.population]).toEqual([env.food, env.poison, 7]);
    expect(Array.from(eco.get(0)!.creature.brain.genome)).toEqual(Array.from(learner.genome));
    for (const m of eco.members) expect(m.birth.energy).toBeGreaterThanOrEqual(1e9);
    for (let t = 0; t < 300; t++) eco.step();
    expect(eco.births).toBe(0);
  });

  it("stay birthless through deaths", () => {
    const env = envById("hunt-grazers")!;
    const config = envConfig(env, 2);
    const eco = new Ecosystem(config, null, { cast: castFor(env, config, randomLearner(env, 2), 2, null, {}) });
    for (let t = 0; t < 1800 && eco.deaths === 0; t++) eco.step();
    expect(eco.deaths).toBeGreaterThan(0);
    for (let t = 0; t < 30; t++) eco.step();
    expect(eco.births).toBe(0);
  });

  it("plays the same episode for the same seed, and a hunter's genome fits the two-species layout", () => {
    const env = envById("hunt-wanderers")!;
    const learner = randomLearner(env, 4);
    expect(learner.genome.length).toBe(genomeLength(layerSizes(envConfig(env, 1), learner.plan)));
    const short: EnvSpec = { ...env, seconds: 5 };
    expect(runEpisode(short, learner, 9)).toEqual(runEpisode(short, learner, 9));
  });

  it("scores the reward from the learner's own food", () => {
    const env: EnvSpec = { ...envById("minefield")!, food: 200, poison: 0, seconds: 20, size: [300, 300] };
    const r = runEpisode(env, randomLearner(env, 1), 3);
    expect(r.reward).toBe(r.food);
    expect(r.seconds).toBeGreaterThan(0);
  });
});

describe("library", () => {
  it("round-trips a learner at 3 decimals and skips malformed entries", () => {
    const l = randomLearner(envById("minefield")!, 1);
    const short = { ...serialiseLearner(l), genome: serialiseLearner(l).genome.slice(1) };
    const lib = parseLibrary({ version: 1, envs: { "minefield": [serialiseLearner(l), { plan: {}, genome: ["x"] }, short], nope: [serialiseLearner(l)] } });
    expect(lib["minefield"]).toHaveLength(1);
    expect(lib["minefield"]![0]!.genome[0]).toBeCloseTo(l.genome[0]!, 3);
    expect(Object.keys(lib)).toEqual(["minefield"]); // only built-in env ids, whose world fixes the layout
    expect(Object.keys(parseLibrary({ version: 2, envs: {} }))).toEqual([]);
  });

  it("ignores prototype keys, and an env drawing rivals from them falls back to random ones", () => {
    const lib = parseLibrary(JSON.parse('{"version":1,"envs":{"__proto__":[{"plan":{}}],"constructor":[]}}'));
    expect(Object.getPrototypeOf(lib)).toBe(null);
    const raw: EnvSpec = { ...envById("rivals")!, seconds: 5, rivals: [{ species: 0, count: 2, source: "library:constructor" }] };
    expect(checkEnv(raw, "ecosystem", 0)).toMatch(/library/); // the gate refuses it
    expect(runEpisode(raw, randomLearner(raw, 1), 3, null, lib).seconds).toBeGreaterThan(0); // and an episode given it anyway falls back
  });
});

describe("creature files", () => {
  const learner = randomLearner(envById("hunt-wanderers")!, 3);
  const file = creatureFile("predator", "Rex", learner, { envs: ["hunt-wanderers"], iterations: 5, from: "random:3", heldStart: 0, heldEnd: 1, date: "2026-10-11" });

  it("round-trip through JSON text", () => {
    const back = parseCreatureFile(JSON.stringify(file));
    expect(typeof back).toBe("object");
    expect(back).toEqual(file);
  });

  it("reject wrong kinds, layouts, sizes and values with a reason", () => {
    const bad = (patch: Record<string, unknown>): unknown => parseCreatureFile({ ...file, ...patch });
    expect(bad({ format: "x" })).toMatch(/not an Evolve World/);
    expect(bad({ kind: "__proto__" })).toMatch(/kind/);
    expect(bad({ kind: "forager" })).toMatch(/genome must have/); // a predator's genome does not fit the one-species layout
    expect(bad({ genome: [...file.genome.slice(1), 1e9] })).toMatch(/finite/);
    expect(bad({ plan: { ...file.plan, hiddenLayers: [64] } })).toMatch(/hiddenLayers/);
    expect(parseCreatureFile("{ not json")).toBe("not a JSON file");
  });

  it("keep training.poisonCost through a parse and a re-parse, and drop a value outside 0 to MAX_POISON_COST like a bad score", () => {
    const withCost = (poisonCost: unknown): unknown => ({ ...file, training: { ...file.training, poisonCost } });
    const kept = parseCreatureFile(JSON.stringify(withCost(2)));
    expect(typeof kept === "object" && kept.training.poisonCost).toBe(2);
    expect(parseCreatureFile(JSON.stringify(kept))).toEqual(kept); // favourites are re-parsed on every add
    for (const edge of [0, MAX_POISON_COST]) expect((parseCreatureFile(withCost(edge)) as { training: { poisonCost?: number } }).training.poisonCost).toBe(edge);
    for (const bad of [-0.5, MAX_POISON_COST + 1, 1e9, NaN, Infinity, "2", null, [2], {}]) {
      const f = parseCreatureFile(withCost(bad));
      expect(typeof f === "object" && "poisonCost" in f.training).toBe(false);
    }
  });

  it("keep names as short plain text", () => {
    const f = parseCreatureFile({ ...file, name: "<img src=x onerror=alert(1)>\u0000" + "x".repeat(200) });
    expect(typeof f === "object" && f.name.length).toBeLessThanOrEqual(80);
    expect(typeof f === "object" && f.name.includes("\u0000")).toBe(false);
  });
});

describe("checkEnv", () => {
  const custom = { ...envById("minefield")!, size: [500, 500], rivals: [{ species: 0, count: 3, source: "pool" }] };

  it("accepts a valid custom env for the learner's world and drops unknown fields", () => {
    const env = checkEnv({ ...custom, extra: 1 }, "ecosystem", 0);
    expect(typeof env === "object" && env.tags).toEqual(["custom"]);
    expect(env).not.toHaveProperty("extra");
  });

  it("rejects worlds that would stall the page or name missing species", () => {
    expect(checkEnv({ ...custom, size: [100000, 500] }, "ecosystem", 0)).toMatch(/sides/);
    expect(checkEnv({ ...custom, rivals: [{ species: 1, count: 2, source: "random" }] }, "ecosystem", 0)).toMatch(/species/);
    expect(checkEnv({ ...custom, rivals: [{ species: 0, count: 99, source: "random" }] }, "ecosystem", 0)).toMatch(/at most/);
    expect(checkEnv({ ...custom, rivals: [{ species: 0, count: 1, source: "library:../x" }] }, "ecosystem", 0)).toMatch(/source/);
    expect(checkEnv({ ...custom, rivals: Array.from({ length: 9 }, () => ({ species: 0, count: 0, source: "random" })) }, "ecosystem", 0)).toMatch(/groups/);
  });

  it("bounds layouts by the world size and keeps rivals out of walled worlds", () => {
    const fence = { ...custom, rivals: [], layout: { kind: "fence", gap: 60 } };
    expect(typeof checkEnv(fence, "ecosystem", 0)).toBe("object");
    expect(checkEnv({ ...fence, layout: { kind: "fence", gap: 300 } }, "ecosystem", 0)).toMatch(/gap/);
    expect(checkEnv({ ...fence, layout: { kind: "patch", radius: 300 } }, "ecosystem", 0)).toMatch(/radius/);
    expect(checkEnv({ ...fence, rivals: [{ species: 0, count: 1, source: "random" }] }, "ecosystem", 0)).toMatch(/does not take rivals/);
  });

  it("keeps custom ids apart from the built-in ones", () => {
    const env = checkEnv({ ...custom, id: "minefield", name: "\u202eevil" }, "ecosystem", 0);
    expect(typeof env === "object" && [env.id, env.name]).toEqual(["custom-minefield", "evil"]);
  });
});

describe("episode reward", () => {
  it("gives a learner that dies no end energy", () => {
    const env: EnvSpec = { ...envById("endurance")!, food: 0, seconds: 60 }; // nothing to eat, so it starves well before the end
    const r = runEpisode(env, randomLearner(env, 1), 1);
    expect(r.seconds).toBeLessThan(60);
    expect(r.energy).toBe(0);
    expect(r.reward).toBeCloseTo(0.1 * r.seconds, 9);
  });
});

describe("cleared boxes", () => {
  it("pay nothing for a box that starts without food", () => {
    const env: EnvSpec = { ...envById("nibble")!, food: 0, poison: 2, seconds: 5 };
    const r = runEpisode(env, randomLearner(env, 1), 4);
    expect(r.reward).toBe(0);
  });

  it("end early only when the learner itself ate every starting food, and pay the seconds left", () => {
    let cleared = 0;
    for (const food of [3, 1]) { // 3 never clears for a random learner, 1 does on some seeds
      const env: EnvSpec = { ...envById("nibble")!, food, poison: 0, size: [200, 200] };
      for (let seed = 1; seed < 40; seed++) {
        const r = runEpisode(env, randomLearner(env, seed), seed);
        expect(r.clearTime >= 0).toBe(r.food >= env.food);
        if (r.food >= env.food) {
          cleared++;
          expect(r.elapsed).toBeLessThan(env.seconds); // the real time; seconds is set to the full length on a clear
          expect(r.clearTime).toBe(r.elapsed);
          expect(r.reward).toBeGreaterThan(r.food); // food plus 0.1 per second left
        } else {
          expect(r.reward).toBe(r.food);
          if (r.elapsed < env.seconds) expect(r.energy).toBeLessThanOrEqual(0); // short of the clear, only starving ends it early
        }
      }
    }
    expect(cleared).toBeGreaterThan(0);
  });
});

describe("every env", () => {
  it("plays a short episode with a finite reward", () => {
    for (const e of ENVS) {
      const env: EnvSpec = { ...e, seconds: Math.min(e.seconds, 2) };
      const r = runEpisode(env, randomLearner(env, 1), 1, null, {});
      expect(Number.isFinite(r.reward), e.id).toBe(true);
      expect(r.seconds, e.id).toBeGreaterThan(0);
    }
  });
});

describe("env groups", () => {
  it("file every built-in env under a group, the small ones outside Advanced", () => {
    for (const e of ENVS) expect(ENV_GROUPS).toContain(groupOf(e));
    expect(groupOf(envById("fence")!)).toBe("Avoid and find a way");
    expect(groupOf(envById("brawl")!)).toBe("Fight");
    expect(groupOf(envById("aggressor")!)).toBe("Fight");
    expect(groupOf(envById("poison-field")!)).toBe("Avoid and find a way");
    expect(groupOf(envById("glimpse")!)).toBe("Memory");
    expect(groupOf(envById("hunt-grazers")!)).toBe("Advanced");
    expect(groupOf(envById("live-patch")!)).toBe("Bigger");
  });

  it("gives every forager group at least three envs (Explore has one, see docs/rl-envs.md)", () => {
    const count = new Map<string, number>();
    for (const e of ENVS) if (e.tags.includes("forager")) count.set(groupOf(e), (count.get(groupOf(e)) ?? 0) + 1);
    for (const g of ENV_GROUPS) if (g !== "Advanced" && g !== "Custom" && g !== "Explore") expect(count.get(g) ?? 0).toBeGreaterThanOrEqual(3);
  });

  it("holds four Time pressure envs, Lap among them, filed with navigation tags but under Time pressure", () => {
    expect(ENVS.filter((e) => groupOf(e) === "Time pressure").length).toBeGreaterThanOrEqual(4);
    expect(groupOf(envById("lap")!)).toBe("Time pressure");
    expect(typeof checkEnv(JSON.parse(JSON.stringify(envById("lap")!)), "ecosystem", 0)).not.toBe("string");
  });

  it("keeps every Bigger env within the custom env limits", () => {
    const bigger = ENVS.filter((e) => groupOf(e) === "Bigger");
    expect(bigger.length).toBeGreaterThanOrEqual(4);
    for (const e of bigger) expect(typeof checkEnv(JSON.parse(JSON.stringify(e)), "ecosystem", 0)).not.toBe("string");
  });
});

describe("hidden food in envs", () => {
  // Per tick, whether any learner ray sees food and any sees the poison behind it, with food hidden for ticks 4 to 9.
  const timeline = (wasm: boolean): string[] => {
    const env = envById("flash")!;
    const base = envConfig(env, 1);
    const config = { ...base, eco: { ...base.eco, wasm } };
    const learner = randomLearner(env, 1);
    const [cx, cy] = [300, 300];
    const offsets = new Ecosystem(config, null, { cast: castFor(env, config, learner, 1, null, {}) }).get(0)!.creature.rayOffsets;
    const cast = castFor(env, config, learner, 1, null, {}, { x: cx, y: cy, heading: -offsets[0]! }); // the first ray points along +x
    const L = learner.plan.rayLength;
    const items = [{ x: cx + 0.5 * L, y: cy, kind: HIT_FOOD }, { x: cx + 0.8 * L, y: cy, kind: HIT_POISON }] as const;
    const eco = new Ecosystem(config, null, { cast, items });
    expect(eco.wasm).toBe(wasm);
    eco.detail = 0;
    const out: string[] = [];
    for (let t = 0; t < 14; t++) {
      if (t === 4) eco.setFoodHidden(true);
      if (t === 10) eco.setFoodHidden(false);
      eco.prepareTick();
      eco.sensePhase();
      const c = eco.get(0)!.creature;
      out.push(`${c.rays.some((r) => r.kind === HIT_FOOD) ? "F" : "-"}${c.rays.some((r) => r.kind === HIT_POISON) ? "P" : "-"}`);
      c.outputs.fill(0);
      eco.finishTick();
    }
    expect(eco.get(0)!.eaten).toBe(0); // the food stays put, so every tick tests the same geometry
    return out;
  };

  it("hides food from the rays on the WASM path exactly when the JS path does", () => {
    const js = timeline(false);
    expect(js.slice(0, 4).every((s) => s[0] === "F")).toBe(true);
    expect(js.slice(4, 10).every((s) => s === "-P")).toBe(true);
    expect(js.slice(10).every((s) => s[0] === "F")).toBe(true);
    if (wasmAvailable()) expect(timeline(true)).toEqual(js);
  });

  it("runs memory envs on the WASM kernels", () => {
    const env = envById("flash")!;
    expect(envConfig(env, 1).eco.wasm).toBe(wasmAvailable());
    expect(runEpisode(env, randomLearner(env, 2), 3).seconds).toBeGreaterThan(0);
  });
});

describe("memory envs", () => {
  it("has at least four, and each runs and passes the custom env checks", () => {
    const memory = ENVS.filter((e) => groupOf(e) === "Memory");
    expect(memory.length).toBeGreaterThanOrEqual(4);
    for (const e of memory) {
      expect(typeof checkEnv(JSON.parse(JSON.stringify(e)), "ecosystem", 0)).not.toBe("string");
      expect(runEpisode(e, randomLearner(e, 2), 3).seconds).toBeGreaterThan(0);
    }
  });

  it("deals the stops layout into evenly sized clusters, away from the start", () => {
    const placed = placeLayout({ kind: "stops", count: 2 }, [600, 600], 8, 0, 5);
    expect(placed.items.length).toBe(8);
    for (const it of placed.items) expect(Math.hypot(it.x - 300, it.y - 300)).toBeGreaterThan(100);
    const side = placed.items.map((it) => (it.x - 300) * (placed.items[0]!.x - 300) + (it.y - 300) * (placed.items[0]!.y - 300) > 0);
    expect(side.filter(Boolean).length).toBe(4);
  });

  it("keeps the stops count through checkEnv and rejects a bad one", () => {
    const spec = JSON.parse(JSON.stringify(envById("two-stops")!));
    const checked = checkEnv(spec, "ecosystem", 0) as EnvSpec;
    expect(checked.layout).toEqual({ kind: "stops", count: 2 });
    for (const count of [0, 1.5, 7, -1]) expect(checkEnv({ ...spec, layout: { kind: "stops", count } }, "ecosystem", 0)).toMatch(/stops count/);
  });
});

describe("chain layout and energy-pressure env", () => {
  const inside = (it: { x: number; y: number }, w: number, h: number): boolean => it.x >= 0 && it.x <= w && it.y >= 0 && it.y <= h;

  it("chain winds food 85 apart inside the room, the first 60 from a start that faces it, the same for the same seed", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const placed = placeLayout({ kind: "chain" }, [500, 500], 10, 0, seed);
      expect(placed.items).toHaveLength(10);
      expect(Math.hypot(placed.items[0]!.x - placed.start.x, placed.items[0]!.y - placed.start.y)).toBeCloseTo(60, 5);
      expect(Math.atan2(placed.items[0]!.y - placed.start.y, placed.items[0]!.x - placed.start.x)).toBeCloseTo(placed.start.heading!, 5);
      for (let k = 1; k < 10; k++) expect(Math.hypot(placed.items[k]!.x - placed.items[k - 1]!.x, placed.items[k]!.y - placed.items[k - 1]!.y)).toBeCloseTo(85, 5);
      for (const it of placed.items) expect(inside(it, 500, 500)).toBe(true);
      expect(placeLayout({ kind: "chain" }, [500, 500], 10, 0, seed)).toEqual(placed);
    }
  });

  it("hand to mouth runs, keeps its layout through checkEnv and sits in Time pressure", () => {
    {
      const e = envById("hand-to-mouth")!;
      const checked = checkEnv(JSON.parse(JSON.stringify(e)), "ecosystem", 0) as EnvSpec;
      expect(typeof checked).not.toBe("string");
      expect(checked.layout).toEqual(e.layout);
      expect(runEpisode(e, randomLearner(e, 2), 3).seconds).toBeGreaterThan(0);
    }
    expect(groupOf(envById("hand-to-mouth")!)).toBe("Time pressure");
  });
});

describe("horizon layout and the explore reward", () => {
  const foodOf = (p: ReturnType<typeof placeLayout>) => p.items.filter((i) => i.kind === HIT_FOOD);
  const env = envById("horizon")!;
  const at = (seed: number, R: number) => placeLayout(env.layout!, env.size, env.food, env.poison, seed, R);

  it("places the clusters beyond the learner's sight for any ray length, in other directions for other seeds, the same for the same seed", () => {
    const dirs = new Set<number>();
    for (const R of [50, 60, 150, 250]) {
      for (let seed = 1; seed <= 25; seed++) {
        const placed = at(seed, R);
        expect(foodOf(placed)).toHaveLength(env.food);
        for (const it of placed.items) {
          expect(it.x >= 0 && it.x <= env.size[0] && it.y >= 0 && it.y <= env.size[1]).toBe(true);
          expect(Math.hypot(it.x - placed.start.x, it.y - placed.start.y)).toBeGreaterThan(R);
        }
        // three clusters of 4, 3 and 3 in turn: different clusters lie more than a sight apart
        const f = foodOf(placed);
        const cl = (k: number): number => (k < 4 ? 0 : k < 7 ? 1 : 2);
        for (let a = 0; a < f.length; a++) for (let b = a + 1; b < f.length; b++) if (cl(a) !== cl(b)) expect(Math.hypot(f[a]!.x - f[b]!.x, f[a]!.y - f[b]!.y)).toBeGreaterThan(R);
        expect(at(seed, R)).toEqual(placed);
        if (R === 150) dirs.add(Math.round(Math.atan2(f[0]!.y - placed.start.y, f[0]!.x - placed.start.x) * 4));
      }
    }
    expect(dirs.size).toBeGreaterThan(5); // the direction is drawn per seed, so it cannot be memorised
  });

  it("starts every panel design with no food in sight", () => {
    for (const d of DESIGN_PANEL) for (let seed = 1; seed <= 5; seed++) for (const it of foodOf(at(seed, d.plan.rayLength))) expect(Math.hypot(it.x - 800, it.y - 800)).toBeGreaterThan(d.plan.rayLength);
  });

  it("scores the explore reward per new cell once: 0 when unset, 0 standing still, cells not ticks when moving", () => {
    const learner = randomLearner(env, 3);
    const walk = (c: { outputs: Float32Array }): void => { c.outputs[OUT_THRUST] = 1; };
    const a = runEpisode({ ...env, reward: { food: 1 } }, learner, 4, null, {}, undefined, walk);
    expect(a.cells).toBeGreaterThan(1);
    expect(a.reward).toBe(a.food); // unset: food only
    expect(runEpisode({ ...env, reward: { food: 1, explore: 0 } }, learner, 4, null, {}, undefined, walk).reward).toBe(a.reward);
    const b = runEpisode({ ...env, reward: { explore: 1 } }, learner, 4, null, {}, undefined, walk);
    expect(b.cells).toBe(a.cells);
    expect(b.reward).toBe(b.cells - 1); // the start cell is free
    expect(b.cells).toBeLessThan(Math.round(env.seconds * 30) / 5); // a payment per tick would be far more
    const still = runEpisode({ ...env, reward: { explore: 1 } }, learner, 4, null, {}, undefined, (c) => { c.outputs[OUT_THRUST] = 0; c.outputs[0] = 1; });
    expect(still.cells).toBe(1);
    expect(still.reward).toBe(0);
  });

  it("keeps the layout and the explore weight through checkEnv, and files the env under Explore", () => {
    const checked = checkEnv(JSON.parse(JSON.stringify(env)), "ecosystem", 0) as EnvSpec;
    expect(typeof checked).not.toBe("string");
    expect(checked.layout).toEqual(env.layout);
    expect(groupOf(env)).toBe("Explore");
    expect((checkEnv({ ...JSON.parse(JSON.stringify(env)), reward: { explore: 0.3 } }, "ecosystem", 0) as EnvSpec).reward.explore).toBe(0.3);
    expect(checkEnv({ ...JSON.parse(JSON.stringify(env)), reward: { explore: 99 } }, "ecosystem", 0)).toMatch(/explore/);
  });
});

describe("trail layout", () => {
  const trail = envById("trail")!;
  const at = (e: EnvSpec, seed: number, R = 150) => placeLayout(e.layout!, e.size, e.food, e.poison, seed, R);

  it("trail spaces the singles 1.8 R + 10 apart on a line through the middle, only the first in view, the start heading 0.5 to 1 rad off the line", () => {
    for (const R of [50, 60, 150, 250]) {
      for (let seed = 1; seed <= 20; seed++) {
        const p = at(trail, seed, R);
        const f = p.items;
        expect(f).toHaveLength(8);
        const g = 1.8 * R + 10;
        const first = Math.max(20, 0.8 * R);
        expect(Math.hypot(f[0]!.x - p.start.x, f[0]!.y - p.start.y)).toBeCloseTo(first, 6);
        for (const k of [1, 2]) expect(Math.hypot(f[k]!.x - f[k - 1]!.x, f[k]!.y - f[k - 1]!.y)).toBeCloseTo(g, 6);
        for (const it of f.slice(1)) expect(Math.hypot(it.x - p.start.x, it.y - p.start.y)).toBeGreaterThan(R);
        for (const it of f) expect(it.x >= 0 && it.x <= trail.size[0] && it.y >= 0 && it.y <= trail.size[1]).toBe(true);
        const u = Math.atan2(f[1]!.y - f[0]!.y, f[1]!.x - f[0]!.x);
        const off = Math.atan2(Math.sin(p.start.heading! - u), Math.cos(p.start.heading! - u));
        expect(Math.abs(off)).toBeGreaterThanOrEqual(0.5 - 1e-9);
        expect(Math.abs(off)).toBeLessThanOrEqual(1 + 1e-9);
        const cache = { x: p.start.x + Math.cos(u) * (first + 3 * g), y: p.start.y + Math.sin(u) * (first + 3 * g) };
        for (const it of f.slice(3)) expect(Math.hypot(it.x - cache.x, it.y - cache.y)).toBeLessThanOrEqual(25 + 1e-6);
        expect(at(trail, seed, R)).toEqual(p);
      }
    }
  });

  it("clamps R to 50..250 and to the world, and places at most `food` items", () => {
    for (const [R, c] of [[10, 50], [400, 250]] as const) {
      const f = at(trail, 3, R).items;
      expect(Math.hypot(f[2]!.x - f[1]!.x, f[2]!.y - f[1]!.y)).toBeCloseTo(1.8 * c + 10, 6);
    }
    const small: EnvSpec = { ...trail, size: [500, 500], food: 2 };
    for (let seed = 1; seed <= 20; seed++) {
      const p = at(small, seed, 250);
      expect(p.items).toHaveLength(2);
      for (const q of [...p.items, p.start]) expect(q.x >= 0 && q.x <= 500 && q.y >= 0 && q.y <= 500).toBe(true);
      const w = at({ ...small, food: 8 }, seed, 250);
      for (const q of w.items) expect(q.x >= 0 && q.x <= 500 && q.y >= 0 && q.y <= 500).toBe(true);
    }
    expect(typeof checkEnv({ ...JSON.parse(JSON.stringify(trail)), size: [400, 400] }, "ecosystem", 0)).toBe("string");
  });

  it("counts late food as exactly the bites after the first half of the episode", () => {
    const learner = randomLearner(trail, 3);
    const seek = (c: { outputs: Float32Array; rays: readonly { kind: number; closeness: number }[]; rayOffsets: Float32Array }): void => {
      let best = 0;
      let at = -1;
      c.rays.forEach((r, i) => { if (r.kind === HIT_FOOD && r.closeness > best) { best = r.closeness; at = i; } });
      c.outputs[OUT_THRUST] = 1;
      c.outputs[0] = at < 0 ? 0 : Math.max(-1, Math.min(1, 3 * c.rayOffsets[at]!));
    };
    const half = Math.floor((trail.seconds * 30) / 2);
    let total = 0;
    let anyLate = 0;
    for (let seed = 1; seed <= 8; seed++) {
      let atHalf = -1;
      let ticks = 0;
      let calls = 0;
      const lateSeek: typeof seek = (c) => { if (++calls > half) seek(c); else c.outputs[OUT_THRUST] = 0; }; // idle through the first half, then hunt
      const r = runEpisode(trail, learner, seed, null, {}, (eco) => { ticks++; if (ticks === half) atHalf = eco.get(0)!.eaten; }, lateSeek);
      if (atHalf >= 0) expect(r.late).toBe(r.food - atHalf);
      else expect(r.late).toBe(0);
      if (r.late > 0) anyLate++;
      total += r.food;
    }
    expect(total).toBeGreaterThan(0);
    expect(anyLate).toBeGreaterThan(0);
  });

  it("keeps its layout through checkEnv and files it under Explore", () => {
    for (const e of [trail]) {
      const checked = checkEnv(JSON.parse(JSON.stringify(e)), "ecosystem", 0) as EnvSpec;
      expect(typeof checked).not.toBe("string");
      expect(checked.layout).toEqual(e.layout);
      expect(groupOf(e)).toBe("Explore");
    }
  });
});

describe("clean sweep", () => {
  it("is a Time pressure env with a small room, five bites and no poison", () => {
    const e = envById("sweep5")!;
    expect([e.size, e.food, e.poison, e.reward]).toEqual([[350, 350], 5, 0, { food: 0.2, fast: 0.2 }]);
    expect(groupOf(e)).toBe("Time pressure");
  });
});

describe("learner input under the WASM kernels", () => {
  it("records the learner's rays and brain input, and backprop RL sees them", () => {
    const env = envById("nibble")!;
    expect(envConfig(env, 1).eco.wasm).toBe(wasmAvailable());
    const learner = randomLearner(env, 3);
    const rec = recordEpisode(env, learner, 5, null, {}, 2, true);
    expect(rec.inputs.some((v) => v !== 0)).toBe(true);
    expect(rec.rays.some((v, k) => k % 2 === 0 && v !== 0)).toBe(true);
    let seen = 0;
    runEpisode(env, learner, 5, null, {}, undefined, (c) => {
      seen += c.brain.layerActivations()[0]!.filter((v) => v !== 0).length > 1 ? 1 : 0;
    });
    expect(seen).toBeGreaterThan(0);
  });
});

describe("rams", () => {
  // A scripted learner charges a weak rival at full speed: the kill is a ram, though the learner's energy drops (it gains the
  // rival's energy from before the hit, at most the damage it took itself).
  it("counts a rival killed by bumping into the learner", () => {
    const env = checkEnv({ id: "ram-test", name: "Ram", size: [200, 200], food: 0, poison: 0, foodRegrow: 0, seconds: 15, collisionDamage: true, learnerEnergy: 300, rivals: [{ species: 0, count: 1, source: "random", energy: 10 }], reward: { ram: 1 } }, "ecosystem", 0) as EnvSpec;
    let rams = 0;
    for (let seed = 1; seed <= 4; seed++) {
      let eco: Ecosystem | null = null;
      const charge = (c: { state: { x: number; y: number; heading: number }; outputs: Float32Array }): void => {
        const rival = eco?.members.find((m) => m.id !== 0)?.creature.state;
        if (!rival) return;
        const turn = Math.atan2(rival.y - c.state.y, rival.x - c.state.x) - c.state.heading;
        c.outputs[0] = Math.max(-1, Math.min(1, 3 * Math.atan2(Math.sin(turn), Math.cos(turn))));
        c.outputs[1] = 1;
      };
      rams += runEpisode(env, randomLearner(env, seed), seed, null, undefined, (e) => (eco = e), charge as never).rams;
    }
    expect(rams).toBeGreaterThan(0);
  });

  // Each clause of the rule on its own: a ram, then the same death with one condition changed.
  const ram = { learnerAlive: true, touchesLearner: true, energyBefore: 5, touchesOtherRival: false, poisonEatenThisTick: false };
  it("credits a rival with energy left that dies touching only the living learner", () => expect(isRam(ram)).toBe(true));
  it("does not credit a rival that starved next to the learner", () => expect(isRam({ ...ram, energyBefore: RAM_MIN_ENERGY })).toBe(false));
  it("does not credit a rival killed by another rival", () => expect(isRam({ ...ram, touchesOtherRival: true })).toBe(false));
  it("does not credit a poison death beside the learner", () => expect(isRam({ ...ram, poisonEatenThisTick: true })).toBe(false));
  it("does not credit a death away from the learner or after it died", () => {
    expect(isRam({ ...ram, touchesLearner: false })).toBe(false);
    expect(isRam({ ...ram, learnerAlive: false })).toBe(false);
  });
});

describe("reward.poison", () => {
  // Random brains in a field of poison eat some: the cost is poison bites times the weight, and only when set.
  const env: EnvSpec = { ...BLANK_ENV, id: "t-poison", size: [200, 200], food: 0, poison: 40, seconds: 10, poisonDamage: 10 };
  const bites = (e: EnvSpec): ReturnType<typeof runEpisode>[] => {
    const learner = randomLearner(e, 1);
    return [1, 2, 3, 4, 5, 6].map((seed) => runEpisode(e, learner, seed, null, {}));
  };
  it("subtracts the weight per poison bite, and leaves envs without it unchanged", () => {
    const plain = bites(env);
    const cost = bites({ ...env, reward: { ...env.reward, poison: 2 } });
    expect(plain.some((r) => r.poison > 0)).toBe(true); // the scripted case does bite poison
    plain.forEach((r, i) => {
      expect(cost[i]!.poison).toBe(r.poison);
      expect(cost[i]!.reward).toBeCloseTo(r.reward - 2 * r.poison, 9);
    });
    expect(bites({ ...env, reward: { ...env.reward, poison: 0 } }).map((r) => r.reward)).toEqual(plain.map((r) => r.reward));
  });
  it("is accepted by checkEnv", () => {
    const e = { ...env, reward: { food: 1, poison: 1 } };
    expect((checkEnv(e, "ecosystem", 0) as EnvSpec).reward.poison).toBe(1);
    expect(typeof checkEnv({ ...e, reward: { food: 1, poison: 99 } }, "ecosystem", 0)).toBe("string");
  });
});

describe("recommended mix", () => {
  it("names real envs", () => {
    expect(RECOMMENDED_MIX.length).toBeGreaterThan(1);
    for (const id of RECOMMENDED_MIX) expect(envById(id)).toBeDefined();
  });
});
