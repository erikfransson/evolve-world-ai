import { randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { dropSpareKernels, layoutConfig, randomLearner, runEpisode } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { WasmBrainBank } from "../../src/typescript/src/sim/wasm/brainKernel.ts";
import { CROWD_BYTES, wasmAvailable } from "../../src/typescript/src/sim/wasm/loader.ts";
import { ResidentStore } from "../../src/typescript/src/sim/wasm/resident.ts";
import { WasmMembers } from "../../src/typescript/src/sim/wasm/membersKernel.ts";
import { WasmCrowd } from "../../src/typescript/src/sim/wasm/crowdKernel.ts";
import { Crowd } from "../../src/typescript/src/sim/crowd.ts";
import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { expectFreshMemory, exportsOf, internalsOf } from "./wasmPools.ts";
import { SenseKernels } from "../../src/typescript/src/sim/wasm/senseKernels.ts";

const bytesOf = (bank: WasmBrainBank): Uint8Array => new Uint8Array(bank.memory.buffer);

describe.skipIf(!wasmAvailable())("kernel reset", () => {
  it("a used bank, reset, holds the bytes of a new bank, and zeros past the new one's memory", () => {
    const fresh = bytesOf(WasmBrainBank.createSync()!).slice();
    const bank = WasmBrainBank.createSync()!;
    const sizes = [40, 300, 300, 5];
    const rng = createRng(3);
    for (let slot = 0; slot < 60; slot++) bank.set(slot, sizes, randomGenome(sizes, rng)); // grows the memory
    const junk = bank.alloc(100000);
    new Uint8Array(bank.memory.buffer, junk, 100000).fill(0xa5);
    bank.reset();
    const used = bytesOf(bank);
    expect(used.byteLength).toBeGreaterThan(fresh.byteLength); // the memory stays grown
    expectFreshMemory(used, fresh);
    bank.set(0, sizes, randomGenome(sizes, rng)); // and takes a brain again
  });

  it("crowd and members kernels made on one store across reset share their instances", () => {
    const bank = WasmBrainBank.createSync()!;
    const store = new ResidentStore(bank);
    const config = layoutConfig("ecosystem");
    const crowd = WasmCrowd.create(store, new Crowd(config, 4))!;
    const members = WasmMembers.create(store)!;
    bank.reset();
    store.reset();
    expect(exportsOf(WasmCrowd.create(store, new Crowd(config, 4)))).toBe(exportsOf(crowd));
    expect(exportsOf(WasmMembers.create(store))).toBe(exportsOf(members));
  });

  it("episodes A, B, A on reused kernels equal fresh kernels each time", () => {
    const run = (env: string, seed: number, fresh: boolean) => {
      if (fresh) dropSpareKernels();
      const e = envById(env)!;
      return runEpisode(e, randomLearner(e, 3), seed);
    };
    const plan = [["nibble", 5], ["race", 6], ["rooms", 5], ["nibble", 5], ["race", 6]] as const;
    const fresh = plan.map(([e, s]) => run(e, s, true));
    dropSpareKernels();
    const reused = plan.map(([e, s]) => run(e, s, false));
    expect(reused).toEqual(fresh);
    expect(reused[3]).toEqual(reused[0]);
  });

  // A world of pop founders on width x width units, stepped so that slots, rows and regions grow, move and are released.
  const world = (pop: number, width: number, seed: number, births = false) => {
    const c = structuredClone(DEFAULT_ECO_CONFIG);
    const k = width / c.world.width;
    c.world.width *= k;
    c.world.height *= k;
    c.eco.initialPopulation = pop;
    c.seed = seed;
    if (births) { // cheap births: low thresholds and short cooldowns, so a few hundred ticks bring some
      c.eco.birthEnergyRange = [60, 80];
      c.eco.birthCostRange = [10, 15];
      c.eco.birthCooldownRange = [0.2, 0.5];
    }
    return c;
  };

  it("kernels reset after a real world hold the bytes of fresh kernels, and zeros beyond", () => {
    const target = world(20, 500, 9);
    const fresh = new Uint8Array(internalsOf(SenseKernels.create(DEFAULT_ECO_CONFIG)!.reset(target)).brains.memory.buffer).slice();
    for (const [pop, width, ticks, births] of [[200, 800, 300, true], [300, 1200, 80, false], [1500, 3000, 15, false], [3000, 5000, 6, false]] as const) {
      const kernels = SenseKernels.create(DEFAULT_ECO_CONFIG)!;
      const eco = new Ecosystem(world(pop, width, 7, births), null, { kernels });
      for (let t = 0; t < ticks; t++) eco.step();
      if (births) expect(eco.speciesCounts[0]!.births).toBeGreaterThan(0);
      // Stale bytes in the last 16 bytes below the mark, which a real world leaves unwritten there, must be cleared too.
      const high = internalsOf(kernels).brains.arena.high;
      const bytes = new Uint8Array(internalsOf(kernels).brains.memory.buffer);
      bytes[high - 1] = 0x5a;
      bytes[high - 16] = 0x5a;
      kernels.reset(target);
      const used = new Uint8Array(internalsOf(kernels).brains.memory.buffer);
      expectFreshMemory(used, fresh);
    }
  }, 120000); // about 3 s of CPU; the wall time is larger on a loaded machine

  it("kernel memory and the arena mark stay put over many worlds on one set of kernels", () => {
    const kernels = SenseKernels.create(DEFAULT_ECO_CONFIG)!;
    const brains = () => internalsOf(kernels).brains;
    const play = () => { // the same small world each time, so a leak shows as growth
      const eco = new Ecosystem(world(60, 500, 7), null, { kernels });
      for (let t = 0; t < 5; t++) eco.step();
    };
    for (let i = 0; i < 5; i++) play();
    const pages = brains().memory.buffer.byteLength as number;
    const high = brains().arena.high as number;
    for (let i = 0; i < 100; i++) play();
    expect(brains().memory.buffer.byteLength).toBe(pages);
    expect(brains().arena.high).toBe(high);
  }, 120000);
});
