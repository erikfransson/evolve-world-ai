import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { dropSpareKernels, layoutConfig, randomLearner, runEpisode } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { WasmBrainBank } from "../../src/typescript/src/sim/wasm/brainKernel.ts";
import { CROWD_BYTES, wasmAvailable } from "../../src/typescript/src/sim/wasm/loader.ts";
import { ResidentStore } from "../../src/typescript/src/sim/wasm/resident.ts";
import { WasmCrowd } from "../../src/typescript/src/sim/wasm/crowdKernel.ts";
import { Crowd } from "../../src/typescript/src/sim/crowd.ts";
import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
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
    expect(used.subarray(0, fresh.byteLength)).toEqual(fresh);
    expect(used.subarray(fresh.byteLength).every((b) => b === 0)).toBe(true);
    bank.set(0, sizes, randomGenome(sizes, rng)); // and takes a brain again
  });

  it("a store hands out one crowd kernel instance for all owners of its memory, across reset", () => {
    const bank = WasmBrainBank.createSync()!;
    const store = new ResidentStore(bank);
    let made = 0;
    const make = () => { made++; return new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))); };
    const a = store.instanceOf(CROWD_BYTES, make);
    bank.reset();
    store.reset();
    expect(store.instanceOf(CROWD_BYTES, make)).toBe(a);
    expect(made).toBe(1);
    const config = layoutConfig("ecosystem");
    expect(WasmCrowd.create(store, new Crowd(config, 4))).not.toBeNull();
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

  it("memory does not grow over many episodes", () => {
    const e = envById("race")!;
    const l = randomLearner(e, 3);
    const total = () => (globalThis.gc?.(), process.memoryUsage().rss);
    for (let i = 0; i < 50; i++) runEpisode(e, l, i);
    const before = total();
    for (let i = 0; i < 400; i++) runEpisode(e, l, 50 + (i % 50));
    expect(total() - before).toBeLessThan(60e6);
  });

  // A world of pop founders on width x width units, stepped so that slots, rows and regions grow, move and are released.
  const world = (pop: number, width: number, seed: number) => {
    const c = structuredClone(DEFAULT_ECO_CONFIG);
    const k = width / c.world.width;
    c.world.width *= k;
    c.world.height *= k;
    c.eco.initialPopulation = pop;
    c.seed = seed;
    return c;
  };

  it("kernels reset after a real world hold the bytes of fresh kernels, and zeros beyond", () => {
    const target = world(20, 500, 9);
    const fresh = new Uint8Array(((SenseKernels.create(DEFAULT_ECO_CONFIG)!.reset(target)) as any).brains.memory.buffer).slice();
    for (const [pop, width, ticks] of [[300, 1200, 80], [1500, 3000, 15], [3000, 5000, 6]] as const) {
      const kernels = SenseKernels.create(DEFAULT_ECO_CONFIG)!;
      const eco = new Ecosystem(world(pop, width, 7), null, { kernels });
      for (let t = 0; t < ticks; t++) eco.step();
      // Stale bytes in the last 16 bytes below the mark, which a real world leaves unwritten there, must be cleared too.
      const high = (kernels as any).brains.arena.high as number;
      const bytes = new Uint8Array((kernels as any).brains.memory.buffer);
      bytes[high - 1] = 0x5a;
      bytes[high - 16] = 0x5a;
      kernels.reset(target);
      const used = new Uint8Array((kernels as any).brains.memory.buffer);
      expect(used.byteLength).toBeGreaterThanOrEqual(fresh.byteLength);
      expect(used.subarray(0, fresh.byteLength)).toEqual(fresh);
      expect(used.subarray(fresh.byteLength).every((b) => b === 0)).toBe(true);
    }
  }, 120000); // about 3 s of CPU; the wall time is larger on a loaded machine
});
