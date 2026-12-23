import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Creature } from "../../src/typescript/src/sim/creature.ts";
import { SenseKernels } from "../../src/typescript/src/sim/wasm/senseKernels.ts";
import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { LAYOUT as L } from "../../src/typescript/src/sim/wasm/layout.ts";
import { wasmAvailable } from "../../src/typescript/src/sim/wasm/loader.ts";
import { WasmBrainBank } from "../../src/typescript/src/sim/wasm/brainKernel.ts";
import { ResidentStore } from "../../src/typescript/src/sim/wasm/resident.ts";
import { POOL_CHUNK_BYTES, bankOf, freeRowsOf, internalsOf, rowAddress, unitBytesOf } from "./wasmPools.ts";

describe.skipIf(!wasmAvailable())("a refused memory growth", () => {
  // A refused memory.grow (the Memory instance's own grow, which Kernel.ensure calls) inside an allocation that follows a free: the freed block must not stay owned by its record,
  // or the next release frees it again and two owners then share it. The slot is left empty (no block, output or ray rows), and the bank keeps working.
  const small = [6, 5, 7], large = [6, 5, 1024]; // 32-byte and 4096-byte output blocks
  // Leaves under 64 KB of memory past the arena, then runs fn with grow throwing.
  function refusedGrow(bank: WasmBrainBank, fn: () => void): void {
    const b = bankOf(bank);
    bank.alloc(Math.floor((bank.memory.buffer.byteLength - b.arena.high - 1024) / 256) * 256);
    expect(bank.memory.buffer.byteLength - b.arena.high).toBeLessThan(POOL_CHUNK_BYTES);
    const grow = bank.memory.grow;
    bank.memory.grow = () => { throw new RangeError("WebAssembly.Memory.grow(): failed to grow memory"); };
    try { fn(); } finally { bank.memory.grow = grow; }
  }
  const fillChunk = (bank: WasmBrainBank, first: number, step: (s: number) => void): void => {
    const b = bankOf(bank);
    for (let s = first; b.small.stats.end - b.small.stats.at >= 4096; s++) step(s); // the chunk cannot hold another 4096-byte block
  };

  it("a refused grow in set() leaves the slot empty, frees nothing twice, and the bank works on (outputs)", () => {
    const bank = WasmBrainBank.createSync()!;
    const inner = bankOf(bank);
    const rng = createRng(6);
    bank.set(0, small, randomGenome(small, rng));
    fillChunk(bank, 1, (s) => bank.set(s, large, randomGenome(large, rng)));
    refusedGrow(bank, () => expect(() => bank.set(0, large, randomGenome(large, rng))).toThrow(/grow/));
    expect(inner.blocks.ptr(0)).toBeUndefined(); // empty: no block, no output block
    expect(inner.outPtr[0]).toBeUndefined();
    bank.release(0);
    bank.set(200, small, randomGenome(small, rng));
    bank.set(201, small, randomGenome(small, rng));
    expect(bank.outputAt(200)).not.toBe(bank.outputAt(201)); // a double free would give both the same block
    bank.set(0, small, randomGenome(small, rng)); // the emptied slot takes a brain again
    // the bank still runs: the other slots forward, then a churn of sets and releases keeps every live output apart and intact
    bank.forwardSlots(Int32Array.of(1, 2, 200, 201, 0), 5);
    const live = new Map<number, number>();
    for (const s of [0, 200, 201]) { live.set(s, 1); }
    for (let step = 0; step < 200; step++) {
      const s = 300 + rng.int(40);
      if (rng.int(3) === 0 && live.has(s)) { bank.release(s); live.delete(s); continue; }
      const n = 1 + rng.int(40);
      const sz = [6, 5, n];
      bank.set(s, sz, randomGenome(sz, rng));
      live.set(s, n);
      for (let i = 0; i < n; i++) bank.f32[bank.outputAt(s) + i] = 1000 * s + i;
    }
    const owners: { ptr: number; bytes: number }[] = [];
    for (let s = 0; s < inner.outPtr.length; s++) if (inner.outPtr[s] !== undefined) owners.push({ ptr: inner.outPtr[s]!, bytes: inner.outBytes[s]! });
    owners.sort((x, y) => x.ptr - y.ptr);
    for (let i = 1; i < owners.length; i++) expect(owners[i - 1]!.ptr + owners[i - 1]!.bytes).toBeLessThanOrEqual(owners[i]!.ptr);
    for (const [s, n] of live) if (s >= 300) for (let i = 0; i < n; i++) expect(bank.f32[bank.outputAt(s) + i]).toBe(1000 * s + i);
  });

  it("a refused grow in fitUnits() leaves the row without units, frees nothing twice, and the store works on", () => {
    const bank = WasmBrainBank.createSync()!;
    const store = new ResidentStore(bank);
    const rng = createRng(7);
    const row = store.add();
    row.fitUnits(1, 1); // 8 bytes: a 16-byte block
    fillChunk(bank, 1, () => store.add().fitUnits(512, 1));
    refusedGrow(bank, () => expect(() => row.fitUnits(512, 1)).toThrow(/grow/));
    expect(row.units.length).toBe(0); // empty: no units
    expect(unitBytesOf(row)).toBe(0);
    row.dropUnits(); // a second free of the 16-byte block would show below
    const a = store.add(), c = store.add();
    a.fitUnits(1, 1); c.fitUnits(1, 1);
    const at = (r: typeof a) => new DataView(bank.memory.buffer).getInt32(rowAddress(r) + L.R_UNITS, true);
    expect(at(a)).not.toBe(at(c));
    row.fitUnits(3, 1); // the emptied row takes units again
    expect([...row.units]).toEqual([0, 0, 0]);
  });

  it("a refused grow for the ray rows in set() leaves the slot empty and frees nothing twice", () => {
    const bank = WasmBrainBank.createSync()!;
    const inner = bankOf(bank);
    const rng = createRng(8);
    const wide = [70, 64, 7];
    bank.set(0, wide, randomGenome(wide, rng), 2); // 512 bytes of ray rows
    refusedGrow(bank, () => expect(() => bank.set(0, wide, randomGenome(wide, rng), 70)).toThrow(/grow/)); // 17920 bytes of them
    expect(inner.blocks.ptr(0)).toBeUndefined(); // empty: no block and no ray rows
    expect(inner.rayPtr[0]).toBeUndefined();
    bank.release(0);
    bank.set(10, wide, randomGenome(wide, rng), 2);
    bank.set(11, wide, randomGenome(wide, rng), 2);
    expect(inner.rayPtr[10]).not.toBe(inner.rayPtr[11]);
  });

  // Past the cap the pool takes blocks from the arena itself and records them; a refused growth there must leave no record, and the slot or row empty.
  it("a refused grow on the arena path past the cap leaves the slot empty and the pool's arena records as they were (outputs)", () => {
    const bank = WasmBrainBank.createSync()!;
    const inner = bankOf(bank);
    inner.smallChunks = 0;
    bank.reset();
    const rng = createRng(9);
    bank.set(0, small, randomGenome(small, rng)); // a 32-byte output, from the arena
    expect(inner.small.stats.overflow.size).toBe(1);
    refusedGrow(bank, () => expect(() => bank.set(0, large, randomGenome(large, rng))).toThrow(/grow/)); // 4096 bytes: a new arena class
    expect(inner.blocks.ptr(0)).toBeUndefined();
    expect(inner.outPtr[0]).toBeUndefined();
    expect(inner.small.stats.overflow.size).toBe(0); // the old block was released and the refused one never recorded
    bank.release(0);
    bank.set(200, small, randomGenome(small, rng));
    bank.set(201, small, randomGenome(small, rng));
    expect(bank.outputAt(200)).not.toBe(bank.outputAt(201));
    expect(inner.small.stats.overflow.size).toBe(2);
  });

  it("a refused grow on the arena path past the cap leaves the row without units and the pool's arena records as they were (units)", () => {
    const bank = WasmBrainBank.createSync()!;
    const inner = bankOf(bank);
    inner.smallChunks = 0;
    bank.reset();
    const store = new ResidentStore(bank);
    const row = store.add();
    row.fitUnits(1, 1); // 8 bytes, from the arena
    expect(inner.small.stats.overflow.size).toBe(1);
    refusedGrow(bank, () => expect(() => row.fitUnits(512, 1)).toThrow(/grow/));
    expect(row.units.length).toBe(0);
    expect(inner.small.stats.overflow.size).toBe(0);
    row.dropUnits();
    const a = store.add(), c = store.add();
    a.fitUnits(1, 1); c.fitUnits(1, 1);
    const at = (r: typeof a) => new DataView(bank.memory.buffer).getInt32(rowAddress(r) + L.R_UNITS, true);
    expect(at(a)).not.toBe(at(c));
    expect(inner.small.stats.overflow.size).toBe(2);
  });

  it("a creature refused for want of memory leaves no row and no slot behind, and the next one takes them", () => {
    const kernels = SenseKernels.create(DEFAULT_ECO_CONFIG, 64)!;
    const plan = { rayCount: 8, raySpread: 2, rayLength: 100, hiddenLayers: [512, 512], memoryShort: 1, memoryLong: 1 }; // its weights need more than what is left
    const genome = randomGenome(layerSizes(DEFAULT_ECO_CONFIG, plan), createRng(4));
    const make = (): Creature => new Creature(DEFAULT_ECO_CONFIG, genome, 1, 2, 0, plan, kernels);
    const first = make();
    const inner = internalsOf(kernels);
    refusedGrow(inner.brains as unknown as WasmBrainBank, () => { for (let i = 0; i < 5; i++) expect(make).toThrow(/grow/); });
    expect(inner.store.states.length).toBe(2); // one row, taken and given back five times
    expect(freeRowsOf(kernels.store).length).toBe(1);
    const next = make();
    expect(freeRowsOf(kernels.store).length).toBe(0);
    expect([first.kernelSlot, next.kernelSlot]).toEqual([0, 1]);
    expect(Array.from(next.brain.genome)).toEqual(Array.from(genome));
  });

  it("ships with pools of at most 8 MB each, so freed blocks cannot pile up past that", () => {
    const { smallChunks, tableChunks } = bankOf(WasmBrainBank.createSync()!);
    expect([smallChunks * POOL_CHUNK_BYTES, tableChunks * POOL_CHUNK_BYTES]).toEqual([8 << 20, 8 << 20]);
  });
});
