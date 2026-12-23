import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { LAYOUT as L } from "../../src/typescript/src/sim/wasm/layout.ts";
import { WasmBrainBank } from "../../src/typescript/src/sim/wasm/brainKernel.ts";
import { wasmAvailable } from "../../src/typescript/src/sim/wasm/loader.ts";
import { ResidentStore } from "../../src/typescript/src/sim/wasm/resident.ts";
import type { ResidentState } from "../../src/typescript/src/sim/wasm/resident.ts";
import { SenseKernels } from "../../src/typescript/src/sim/wasm/senseKernels.ts";
import { ecoKernels, freeRowsOf, kernelsOf, sparesOf, stateHash, statesOf, tableOf } from "./wasmPools.ts";

// Released rows of the resident store are handed out lowest address first (a min-heap), so the live rows settle in the lowest addresses instead of scattering among the freed ones.
// Only addresses and the visit order change: a world on this policy equals the same world on the earlier most-recently-freed-first policy, and a world whose sense and step batches
// are visited in a different random order every tick equals the plain one, tick for tick.

function heapOk(free: ResidentState[]): void {
  for (let i = 1; i < free.length; i++) if (free[(i - 1) >> 1]!.ptr > free[i]!.ptr) throw new Error(`heap order broken at ${i}`);
}

// Runs with the earlier policy (the most recently freed row first) in place of the heap, on the store's own free list.
function newestFirst<T>(run: () => T): T {
  const proto = ResidentStore.prototype as unknown as { pushFree(s: ResidentState): void; popLowest(): ResidentState | undefined };
  const { pushFree, popLowest } = proto;
  proto.pushFree = function (this: { free: ResidentState[] }, s) { this.free.push(s); };
  proto.popLowest = function (this: { free: ResidentState[] }) { return this.free.pop(); };
  try { return run(); } finally { proto.pushFree = pushFree; proto.popLowest = popLowest; }
}

// Gives the sense and step batches a new random visit order every tick (copies of the table's rows, selves shuffled together), leaving the table alone.
function shuffleVisits(eco: Ecosystem, seed: number): void {
  const rng = createRng(seed);
  const shuffled = (rows: Int32Array, selves: Int32Array | null, n: number): [Int32Array, Int32Array | null] => {
    const r = rows.slice(0, n), s = selves ? selves.slice(0, n) : null;
    for (let i = n - 1; i > 0; i--) {
      const j = rng.int(i + 1);
      [r[i], r[j]] = [r[j]!, r[i]!];
      if (s) [s[i], s[j]] = [s[j]!, s[i]!];
    }
    return [r, s];
  };
  const e = eco as unknown as { senseRows(rows: Int32Array, selves: Int32Array, n: number): void };
  const sense = e.senseRows.bind(e);
  e.senseRows = (rows, selves, n) => { const [r, s] = shuffled(rows, selves, n); sense(r, s!, n); };
  const stepper = ecoKernels(eco).stepper as unknown as { step(rows: Int32Array, n: number, ...rest: unknown[]): void };
  const step = stepper.step.bind(stepper);
  stepper.step = (rows, n, ...rest) => step(shuffled(rows, null, n)[0], n, ...rest);
}

describe.skipIf(!wasmAvailable())("resident row pool, lowest address first", () => {
  it("hands out the lowest freed row, never a live one, and carves new rows only when none is free (random add and release against a model)", () => {
    const store = new ResidentStore(WasmBrainBank.createSync()!);
    const rng = createRng(3);
    const live = new Map<number, ResidentState>(); // by address
    const freeModel = new Set<number>();
    let top = 0; // the highest address ever handed out
    for (let step = 0; step < 6000; step++) {
      if (live.size > 0 && (rng.int(100) < 48 || live.size > 900)) { // release a random live row
        const keys = [...live.keys()];
        const ptr = keys[rng.int(keys.length)]!;
        store.release(live.get(ptr)!);
        live.delete(ptr);
        freeModel.add(ptr);
      } else {
        const wanted = freeModel.size > 0 ? Math.min(...freeModel) : -1;
        const s = store.add();
        expect(live.has(s.ptr)).toBe(false); // two creatures on one row
        if (wanted >= 0) { expect(s.ptr).toBe(wanted); freeModel.delete(wanted); } else expect(s.ptr).toBeGreaterThan(top); // carved rows only grow
        top = Math.max(top, s.ptr);
        live.set(s.ptr, s);
      }
      if (step % 100 === 0) {
        heapOk(freeRowsOf(store));
        expect(freeRowsOf(store).map((s) => s.ptr).sort((a, b) => a - b)).toEqual([...freeModel].sort((a, b) => a - b));
      }
    }
    expect(statesOf(store).length).toBe(live.size + freeModel.size); // every row ever carved is live or free
  });

  it("forgets its free rows on reset", () => {
    const store = new ResidentStore(WasmBrainBank.createSync()!);
    const rows = Array.from({ length: 10 }, () => store.add());
    for (const r of rows) store.release(r);
    expect(freeRowsOf(store)).toHaveLength(10);
    store.bank.reset();
    store.reset();
    expect(freeRowsOf(store)).toHaveLength(0);
    expect(statesOf(store)).toHaveLength(0);
    expect(store.add().ptr).toBe(store.add().ptr - L.ROW_BYTES); // carved afresh, in order
  });

  const config = (seed: number) => {
    const c = structuredClone(DEFAULT_ECO_CONFIG);
    c.seed = seed;
    c.world = { ...c.world, width: 1800, height: 1200, foodDensity: 1.5, respawn: true };
    Object.assign(c.eco, { initialPopulation: 90, maxPopulation: 200, birthReserve: 20, structuralRate: 0.8, planDrift: 0.03, rayCountRange: [1, 16], aging: true, agingStart: 8, agingRate: 3, foundersVary: true, birthEnergyRange: [20, 40], birthCostRange: [8, 15], birthCooldownRange: [1, 3], foodRegrow: 0.6, foodMaxDensity: 2 });
    c.creature = { ...c.creature, startEnergy: 30 };
    return c;
  };
  // The rows of live creatures (members and the dead kept for reuse) are distinct, are exactly the carved rows that are not free, and no free row is one of them; the sense batch is ascending in
  // address and each entry points at its own member. Returns the mean row address of the live rows.
  function checkRows(eco: Ecosystem, heap: boolean): number {
    const store = kernelsOf(eco).store;
    const rows = [...eco.members, ...sparesOf(eco).flat()].map((m) => (m as unknown as { creature: { resident: { ptr: number } } }).creature.resident.ptr);
    expect(new Set(rows).size).toBe(rows.length);
    const free = freeRowsOf(store);
    if (heap) heapOk(free);
    for (const r of free) expect(rows).not.toContain(r.ptr);
    expect(statesOf(store).length).toBe(rows.length + free.length);
    const t = tableOf(eco);
    for (let k = 0; k < eco.members.length; k++) {
      expect((eco.members[t.visitSelves[k]!] as unknown as { creature: { resident: { ptr: number } } }).creature.resident.ptr).toBe(t.visitRows[k]);
      if (k > 0) expect(t.visitRows[k - 1]!).toBeLessThan(t.visitRows[k]!);
    }
    return rows.reduce((a, b) => a + b, 0) / rows.length;
  }
  function churn(eco: Ecosystem, ticks: number, check: boolean, heap = true): { hashes: number[]; top: number[] } {
    const rng = createRng(11);
    const cfg = config(1);
    const hashes: number[] = [], top: number[] = [];
    for (let t = 0; t < ticks; t++) {
      if (t % 3 === 0 && t < ticks / 2) { // uploads in the first half, so the second half is a decline that frees rows
        const plan = { rayCount: 1 + rng.int(16), raySpread: rng.range(0.3, 6), rayLength: rng.range(40, 300), hiddenLayers: [4 + rng.int(8)], memoryShort: rng.int(3), memoryLong: rng.int(3) };
        eco.insertCreature({ genome: randomGenome(layerSizes(cfg, plan), rng), plan, x: rng.range(50, 1700), y: rng.range(50, 1100), hue: 10, name: "t" });
      }
      eco.step();
      if (t % 5 === 0) { // the dead kept for reuse that a full spare pool would have let go: their rows and slots are released, as Ecosystem does when the pool is full
        for (const list of sparesOf(eco)) for (let i = 0; i < 12 && list.length > 0; i++) ecoKernels(eco).release(list.shift()!.creature as never);
      }
      if (check && t % 4 === 0) top.push(checkRows(eco, heap));
      hashes.push(stateHash(eco).hash);
    }
    return { hashes, top };
  }

  it("keeps every row single-owner and every free row unowned through churn, and the world equals the most-recently-freed-first policy tick for tick", () => {
    const newest = newestFirst(() => churn(new Ecosystem(config(1), null, { kernels: SenseKernels.create(config(1), 64)! }), 240, true, false));
    const lowest = churn(new Ecosystem(config(1), null, { kernels: SenseKernels.create(config(1), 64)! }), 240, true);
    expect(lowest.hashes).toEqual(newest.hashes);
    // and the policies really differ: the rows used are not the same, and after the releases the lowest-first world's live rows sit lower on average
    expect(lowest.top).not.toEqual(newest.top);
    expect(lowest.top[lowest.top.length - 1]!).toBeLessThan(newest.top[newest.top.length - 1]!);
  });

  it("gives the same world when the sense and step batches are visited in a different random order every tick", () => {
    const plain = churn(new Ecosystem(config(1)), 240, true);
    const eco = new Ecosystem(config(1));
    shuffleVisits(eco, 5);
    expect(churn(eco, 240, true).hashes).toEqual(plain.hashes);
  });
});
