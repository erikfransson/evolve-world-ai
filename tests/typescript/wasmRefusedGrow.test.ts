import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { wasmAvailable } from "../../src/typescript/src/sim/wasm/loader.ts";
import { WasmBrainBank } from "../../src/typescript/src/sim/wasm/brainKernel.ts";
import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { SenseKernels } from "../../src/typescript/src/sim/wasm/senseKernels.ts";
import { Region, growRegion } from "../../src/typescript/src/sim/wasm/resident.ts";

// A refused WebAssembly memory.grow (the Memory instance's own grow, which Kernel.ensure calls) inside an allocation that follows a free: no record may keep naming the freed block,
// because the tick loop keeps running after a failed tick and the next allocation would share the block. After the throw the next call must throw again or work, never run on shared memory.
interface Inner { arena: { high: number }; runPtr: number; runCap: number; orderPtr: number; markPtr: number; descCap: number }
const sizes = [6, 5, 7];

// Leaves between keep and keep + 256 bytes of memory past the arena, so an allocation above that must grow the memory.
function squeeze(bank: WasmBrainBank, keep: number): void {
  const b = bank as unknown as Inner;
  bank.alloc(Math.floor((bank.memory.buffer.byteLength - b.arena.high - keep) / 256) * 256);
  expect(bank.memory.buffer.byteLength - b.arena.high - keep).toBeLessThan(256);
}
function refusing<T>(bank: WasmBrainBank, fn: () => T): T {
  const grow = bank.memory.grow;
  bank.memory.grow = () => { throw new RangeError("WebAssembly.Memory.grow(): failed to grow memory"); };
  try { return fn(); } finally { bank.memory.grow = grow; }
}
// Another block taken after the failure does not lie inside the region [ptr, ptr + bytes).
function apart(bank: WasmBrainBank, ptr: number, bytes: number): void {
  const other = bank.alloc(256);
  expect(other + 256 <= ptr || other >= ptr + bytes, `a new block at ${other} lies inside ${ptr} + ${bytes}`).toBe(true);
}

describe.skipIf(!wasmAvailable())("refused memory growth leaves no record naming a freed block", () => {
  it("runRegion: the run list is gone after the throw, the next call throws again or works, and shares nothing", () => {
    const bank = WasmBrainBank.createSync()!;
    const inner = bank as unknown as Inner;
    bank.runRegion(10); // 64 entries
    squeeze(bank, 1024);
    refusing(bank, () => {
      expect(() => bank.runRegion(20000)).toThrow(/grow/);
      expect(inner.runCap).toBe(0); // nothing owned, so not the larger capacity either
      expect(() => bank.runRegion(20000)).toThrow(/grow/); // rather than return the freed block
    });
    const run = bank.runRegion(20000);
    apart(bank, run, 80000);
  });

  it("growRegion: the region owns nothing after the throw, the next call throws again or works, and shares nothing", () => {
    const bank = WasmBrainBank.createSync()!;
    const r = new Region();
    growRegion(bank, r, 1000);
    squeeze(bank, 1024);
    refusing(bank, () => {
      expect(() => growRegion(bank, r, 200000)).toThrow(/grow/);
      expect(r.cap).toBe(0);
      expect(r.ptr).toBe(0); // readers that skip growRegion (the stepper's rock tables, the crowd) would otherwise read the freed block
      expect(() => growRegion(bank, r, 200000)).toThrow(/grow/);
    });
    const at = growRegion(bank, r, 200000);
    apart(bank, at, 250000);
  });

  it("ensureSlots: the marks are made again by the next forwardRun, and the freed marks are not shared", () => {
    const bank = WasmBrainBank.createSync()!;
    const inner = bank as unknown as Inner;
    const rng = createRng(3);
    bank.set(128, sizes, randomGenome(sizes, rng)); // 129 slots: 256-byte marks
    const need = Math.ceil(258 * 64 / 256) * 256; // the descriptors of 258 slots, taken before the 512-byte marks
    squeeze(bank, need + 256);
    refusing(bank, () => expect(() => bank.set(129, sizes, randomGenome(sizes, rng))).toThrow(/grow/));
    const freed = bank.alloc(256);
    expect(freed).not.toBe(inner.markPtr);
    bank.set(129, sizes, randomGenome(sizes, rng)); // the slot number is taken again
    const run = bank.runRegion(2);
    new Int32Array(bank.memory.buffer).set([128, 129], run >> 2);
    bank.forwardRun(2);
    expect(inner.markPtr).not.toBe(freed);
    expect(inner.markPtr).toBeGreaterThan(0);
  });

  it("copyOrder: the order is copied again by the next forwardRun after a refused allocation", () => {
    const bank = WasmBrainBank.createSync()!;
    const inner = bank as unknown as Inner;
    const rng = createRng(4);
    const run = (n: number) => { const at = bank.runRegion(n); new Int32Array(bank.memory.buffer).set(Array.from({ length: n }, (_, i) => i), at >> 2); bank.forwardRun(n); };
    for (let s = 0; s < 3; s++) bank.set(s, sizes, randomGenome(sizes, rng));
    run(3); // the order array holds 64 slots: a 256-byte copy
    for (let s = 3; s < 70; s++) bank.set(s, sizes, randomGenome(sizes, rng)); // 128 entries now: a 512-byte copy
    squeeze(bank, 256);
    refusing(bank, () => {
      expect(() => run(3)).toThrow(/grow/);
      expect(inner.orderPtr).toBe(-1);
      expect(() => run(3)).toThrow(/grow/); // rather than run on the freed copy
    });
    run(70); // works, and the run list holds every slot once (forwardRun throws otherwise)
    expect(inner.orderPtr).toBeGreaterThan(0);
  });

  // The callers below own wasm addresses: a synced flag is set only after the work it stands for, and a record never names a block that is not held.
  const world = (seed: number, extra: Record<string, number> = {}) => {
    const c = structuredClone(DEFAULT_ECO_CONFIG);
    c.seed = seed;
    c.world = { ...c.world, width: 2400, height: 1600, foodDensity: 1.5, respawn: true, ...extra };
    Object.assign(c.eco, { initialPopulation: 120, maxPopulation: 300 });
    const kernels = SenseKernels.create(c, 64)!;
    return { kernels, eco: new Ecosystem(c, null, { kernels }) as any };
  };
  const refuse = (): never => { throw new RangeError("WebAssembly.Memory.grow(): failed to grow memory"); };

  it("syncItems: a refused item table leaves the senser unsynced, so the next tick packs afresh instead of patching through the freed table", () => {
    const { kernels, eco } = world(9);
    for (let t = 0; t < 10; t++) eco.step();
    const sn = (kernels as any).senser;
    const items = eco.items;
    const row = 3, y = (row + 0.5) * items.cell; // move items into one row until it holds more than its run: the patch fails and the rows are packed again
    for (let i = 0, moved = 0; i < items.kinds.length && moved < sn.rowCap + 40; i++) {
      if (items.kinds[i] === 0 || Math.floor(items.ys[i] / items.cell) === row) continue;
      items.setItem(i, 5 + ((moved++ * 37) % (items.width - 10)), y, items.kinds[i]);
    }
    const grow = sn.grow.bind(sn);
    sn.grow = (r: Region, bytes: number) => (r === sn.rItemXY && bytes > r.cap ? refuse() : grow(r, bytes));
    expect(() => eco.step()).toThrow(/grow/);
    sn.grow = grow;
    expect(sn.synced).not.toBe(items); // synced would leave pXY naming the freed block
    eco.step(); // packs again
    expect(sn.pXY).toBe(sn.rItemXY.ptr);
    expect(sn.pXY).toBeGreaterThan(0);
  });

  it("syncTerrain: a refused rock table leaves the terrain unsynced, so the next step writes the rock again", () => {
    const { kernels, eco } = world(5, { stoneDensity: 0.03 });
    const st = (kernels as any).stepper;
    expect(eco.items.terrain.rockCount).toBeGreaterThan(0);
    const store = st.store;
    const grow = store.grow.bind(store);
    store.grow = (r: Region, bytes: number) => (r === st.rRock[1] ? refuse() : grow(r, bytes));
    expect(() => eco.step()).toThrow(/grow/);
    store.grow = grow;
    expect(st.terrain).toBeNull(); // marked synced, the rock tables would stay empty
    eco.step();
    const t = eco.items.terrain;
    expect(st.terrain).toBe(t);
    expect(st.rRock[2].ptr).toBeGreaterThan(0);
    expect(store.f64[st.rRock[2].ptr >> 3]).toBe(t.rockX[0]);
  });

  it("attach: a refused offset table leaves the creature not admitted, with no brain block and no owner left", () => {
    const { kernels, eco } = world(3);
    for (let t = 0; t < 10; t++) eco.step();
    const k = kernels as any;
    const plan = { rayCount: 13, raySpread: 2.345, rayLength: 211, hiddenLayers: [31, 27, 3], memoryShort: 7, memoryLong: 2 }; // no member has this plan: a new offset table
    const spec = { genome: randomGenome(layerSizes(eco.config, plan), createRng(3)), plan, x: 1200, y: 800, hue: 10, name: "u" };
    const setOffsets = k.senser.setOffsets.bind(k.senser);
    k.senser.setOffsets = refuse;
    expect(() => eco.insertCreature(spec)).toThrow(/grow/);
    k.senser.setOffsets = setOffsets;
    const held = new Set<number>(k.freeSlots);
    for (const m of eco.members) held.add(m.creature.kernelSlot);
    for (const m of eco.spare.lists.flat()) held.add(m.creature.kernelSlot);
    for (let s = 0; s < k.nextSlot; s++) if (!held.has(s)) expect(k.brains.blocks.blockPtr[s], `slot ${s} holds a block no creature owns`).toBeUndefined();
    for (let t = 0; t < 30; t++) eco.step(); // compactions run: one meeting a block without an owner would throw
  });

  it("crowd grid: after a refused region nothing reads the old grid, whose blocks may be freed, before the next rebuild makes a new one", () => {
    const VIEWS = ["xs", "ys", "energies", "species", "owners", "cellStart", "occupied"];
    const regions = Object.keys((world(11).eco.wasmCrowd as any).region);
    expect(regions.length).toBe(14);
    let refused = 0;
    for (const name of regions) {
      const { eco } = world(11);
      for (let t = 0; t < 10; t++) eco.step();
      const crowd = eco.crowd, wasm = eco.wasmCrowd, store = wasm.store, region = wasm.region[name];
      const plan = { rayCount: 5, raySpread: 2, rayLength: 200, hiddenLayers: [6], memoryShort: 1, memoryLong: 1 };
      const need = Math.floor(region.cap / 4) + 1; // more creatures than any region of one i32 or f64 each has room for
      while (eco.members.length < Math.min(need, 290)) {
        const i = eco.members.length;
        eco.insertCreature({ genome: randomGenome(layerSizes(eco.config, plan), createRng(i)), plan, x: 20 + (i * 97) % 2300, y: 20 + (i * 61) % 1500, hue: 10, name: "u" });
      }
      const grow = store.grow.bind(store);
      let hit = false;
      store.grow = (r: Region, bytes: number) => {
        if (r !== region || bytes <= r.cap) return grow(r, bytes);
        hit = true;
        if (r.cap) store.bank.free(r.ptr, r.cap); // as growRegion leaves it when its allocation throws
        r.cap = r.ptr = 0;
        return refuse();
      };
      if (["count", "start"].includes(name)) { eco.step(); expect(hit).toBe(false); continue; } // sized by the world, so they never grow again
      expect(() => eco.step(), name).toThrow(/grow/);
      store.grow = grow;
      refused++;
      // Traps: a read of the old views, or a kernel call on the old addresses, before rebuild has run to its end.
      let rebuilt = false;
      const reads: string[] = [];
      for (const v of VIEWS) {
        let held = crowd[v];
        Object.defineProperty(crowd, v, { configurable: true, enumerable: true, get() { if (!rebuilt) reads.push(v); return held; }, set(x) { held = x; } });
      }
      const real = wasm.exports;
      const trapped = Object.fromEntries(["pack", "touch", "sweep", "refresh"].map((f) => [f, (c: number) => { if (!rebuilt) reads.push(f); return real[f](c); }]));
      Object.defineProperty(wasm, "exports", { value: { ...trapped, rebuild: (c: number) => { real.rebuild(c); rebuilt = true; } } });
      for (let t = 0; t < 30; t++) eco.step();
      expect(rebuilt, name).toBe(true);
      expect(reads, name).toEqual([]);
      expect(crowd.xs.byteOffset).toBe(wasm.region.xs.ptr); // the views name the blocks held now
      expect(crowd.occupied.byteOffset).toBe(wasm.region.occupied.ptr);
    }
    expect(refused).toBe(12);
  }, 60000);
});
