import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { LAYOUT as L } from "../../src/typescript/src/sim/wasm/layout.ts";
import { wasmAvailable } from "../../src/typescript/src/sim/wasm/loader.ts";
import { SenseKernels } from "../../src/typescript/src/sim/wasm/senseKernels.ts";
import { accountPool, ecoKernels, expectFreshMemory, internalsOf, kernelsOf, seq, stateHash, withSmallCap, type Table } from "./wasmPools.ts";

// The ray offset tables live in a pool of chunks (ChunkPool in chunkPool.ts, owned by the senser). Churn over ray counts 1 to 64 recycles its free lists.
const config = (seed: number) => {
  const c = structuredClone(DEFAULT_ECO_CONFIG);
  c.seed = seed;
  c.world = { ...c.world, width: 1800, height: 1200, foodDensity: 1.5, respawn: true };
  Object.assign(c.eco, { initialPopulation: 90, maxPopulation: 200, birthReserve: 20, structuralRate: 0.8, planDrift: 0.03, rayCountRange: [1, 64], aging: true, agingStart: 8, agingRate: 3, foundersVary: true, birthEnergyRange: [20, 40], birthCostRange: [8, 15], birthCooldownRange: [1, 3], foodRegrow: 0.6, foodMaxDensity: 2 });
  c.creature = { ...c.creature, startEnergy: 30 };
  return c;
};

// Every table holds its creature's cos and sin, the held tables are all the tables there are, and no two live tables overlap.
function checkTables(eco: Ecosystem): { tables: number; overflow: number; zero: number } {
  const sn = kernelsOf(eco).senser, pool = kernelsOf(eco).brains.tables;
  const buf = sn.bank.memory.buffer;
  const all: Table[] = [];
  for (const head of sn.tables.values()) for (let t: Table | undefined = head; t; t = t.next) all.push(t);
  const held = new Map<Table, number>();
  for (const t of sn.slotTable) if (t) held.set(t, (held.get(t) ?? 0) + 1);
  expect(held.size).toBe(all.length);
  for (const t of all) {
    expect(held.get(t)).toBe(t.refs);
    const n = t.bits.length;
    const off = new Float32Array(t.bits.buffer, t.bits.byteOffset, n);
    const tab = new Float64Array(buf, t.ptr, 2 * n);
    for (let i = 0; i < n; i++) if (tab[i] !== Math.cos(off[i]!) || tab[n + i] !== Math.sin(off[i]!)) throw new Error(`table at ${t.ptr} wrong at ray ${i}`);
  }
  // A table of 0 rays has 0 bytes and may share its address with a neighbour (the pool does not advance); accountPool leaves it out of the overlap checks.
  const { overflow } = accountPool(pool.stats, all.map((t) => ({ ptr: t.ptr, bytes: t.bytes, what: `table at ${t.ptr}` })));
  for (const m of eco.members) {
    const c = m.creature;
    expect(new DataView(buf).getInt32(c.resident!.ptr + L.R_OFFSETS, true)).toBe(sn.slotTable[c.kernelSlot]!.ptr);
  }
  return { tables: all.length, overflow, zero: all.filter((t) => t.bytes === 0).length };
}

// Steps a world with births, deaths and uploads (insertCreature) of 0 to 64 rays; returns the hash of every tick.
function churn(eco: Ecosystem, ticks: number, check: boolean): { hashes: number[]; pooled: number; fallback: number; zero: number; chunks: number } {
  const rng = createRng(11);
  const cfg = config(1);
  const hashes: number[] = [];
  let pooled = 0, fallback = 0, zero = 0, k = 0;
  for (let t = 0; t < ticks; t++) {
    if (t % 3 === 0) {
      const rays = 1 + ((k++ * 7) % 64);
      const plan = { rayCount: rays, raySpread: rng.range(0.3, 6), rayLength: rng.range(40, 300), hiddenLayers: [4 + rng.int(8)], memoryShort: rng.int(3), memoryLong: rng.int(3) };
      eco.insertCreature({ genome: randomGenome(layerSizes(cfg, plan), rng), plan, x: rng.range(50, 1700), y: rng.range(50, 1100), hue: 10, name: "t" });
    }
    eco.step();
    if (check && t % 4 === 0) {
      const r = checkTables(eco);
      pooled = Math.max(pooled, r.tables - r.overflow); fallback = Math.max(fallback, r.overflow); zero = Math.max(zero, r.zero);
    }
    hashes.push(stateHash(eco).hash);
  }
  return { hashes, pooled, fallback, zero, chunks: kernelsOf(eco).brains.tables.stats.chunks };
}

const TICKS = 160;

describe.skipIf(!wasmAvailable())("ray offset table pool", () => {
  it("holds every live creature's cos and sin in its own bytes through churn over 0 to 64 rays", () => {
    const r = churn(new Ecosystem(config(1)), TICKS, true);
    expect(r.pooled).toBeGreaterThan(50);
    expect(r.fallback).toBe(0);
  });

  it("gives a table of 0 rays no bytes: it may share its address with the next table, which the overlap check above leaves out on purpose", () => {
    const eco = new Ecosystem(config(1));
    const pool = kernelsOf(eco).brains.tables;
    const a = pool.alloc(0);
    expect(pool.alloc(0)).toBe(a);
    const b = pool.alloc(48);
    expect(b).toBe(a);
    expect(pool.alloc(16)).toBe(b + 48);
  });

  it("gives the same world with the chunk cap forced to one chunk as with the normal cap, pooled and arena tables mixed", () => {
    const normal = churn(new Ecosystem(config(1)), TICKS, true);
    const kernels = withSmallCap(config(1), 128, 1);
    const capped = churn(new Ecosystem(config(1), null, { kernels }), TICKS, true);
    expect(capped.chunks).toBe(1);
    expect(capped.pooled).toBeGreaterThan(0);
    expect(capped.fallback).toBeGreaterThan(0);
    expect(seq(capped.hashes)).toBe(seq(normal.hashes));
  });

  it("leaves no chunks or free lists after a reset, and a world on the reset kernels equals one on fresh kernels", () => {
    const eco = new Ecosystem(config(1));
    churn(eco, TICKS, false);
    const used = ecoKernels(eco);
    const sn = internalsOf(used).senser, tables = () => internalsOf(used).brains.tables.stats;
    expect(tables().chunks).toBeGreaterThan(0);
    used.reset(config(1));
    expect(tables().chunks).toBe(0);
    expect(tables().overflow.size).toBe(0);
    expect(tables().free.filter((l) => l && l.length > 0)).toHaveLength(0);
    expect(sn.tables.size).toBe(0);
    expectFreshMemory(new Uint8Array(sn.bank.memory.buffer), new Uint8Array(internalsOf(SenseKernels.create(config(1), 64)!).brains.memory.buffer).slice());
    const reused = churn(new Ecosystem(config(2), null, { kernels: used }), 100, false);
    const clean = churn(new Ecosystem(config(2)), 100, false);
    expect(seq(reused.hashes)).toBe(seq(clean.hashes));
  });
});
