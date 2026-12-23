import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { LAYOUT as L } from "../../src/typescript/src/sim/wasm/layout.ts";
import { wasmAvailable } from "../../src/typescript/src/sim/wasm/loader.ts";
import { SenseKernels } from "../../src/typescript/src/sim/wasm/senseKernels.ts";
import { WasmBrainBank } from "../../src/typescript/src/sim/wasm/brainKernel.ts";
import { ChunkPool } from "../../src/typescript/src/sim/wasm/chunkPool.ts";
import { ResidentStore } from "../../src/typescript/src/sim/wasm/resident.ts";
import { POOL_CHUNK_BYTES, accountPool, expectFreshMemory, kernelsOf, must, seq, stateHash, withSmallCap, bankOf, ecoKernels, internalsOf, statesOf, type Live, type Member } from "./wasmPools.ts";

// Brain output vectors and memory units live in the bank's small pool (ChunkPool, 64 KB chunks). Past the pool's cap, or above a chunk, a block comes from the arena and the pool records it (`overflow`).
// The reference for every check is the same world with the pool cap at zero, where every block comes from the arena. Only addresses differ, so the full state hashes must be equal.
const config = (seed: number, population = 90) => {
  const c = structuredClone(DEFAULT_ECO_CONFIG);
  c.seed = seed;
  c.world = { ...c.world, width: 1800, height: 1200, foodDensity: 1.5, respawn: true };
  Object.assign(c.eco, { initialPopulation: population, maxPopulation: 2 * population + 20, birthReserve: 20, structuralRate: 0.8, planDrift: 0.03, rayCountRange: [1, 16], aging: true, agingStart: 8, agingRate: 3, foundersVary: true, birthEnergyRange: [20, 40], birthCostRange: [8, 15], birthCooldownRange: [1, 3], foodRegrow: 0.6, foodMaxDensity: 2 });
  c.creature = { ...c.creature, startEnergy: 30 };
  return c;
};

// Every small vector is where its owners say and the pool accounts for all of them.
function checkSmall(eco: Ecosystem): { pooled: number; overflow: number } {
  const k = kernelsOf(eco);
  const bank = k.brains, pool = bank.small;
  const dv = new DataView(bank.memory.buffer);
  const live: Live[] = [];
  // dead creatures kept for reuse still hold their vectors, so the owners are every bank slot and every resident row, not only the members
  for (let slot = 0; slot < bank.outPtr.length; slot++) {
    const at = bank.outPtr[slot];
    if (at !== undefined) live.push({ ptr: at, bytes: bank.outBytes[slot]!, what: `output of slot ${slot}` });
  }
  for (const st of k.store.states) {
    if (st.unitBytes === 0) continue;
    live.push({ ptr: dv.getInt32(st.ptr + L.R_UNITS, true), bytes: ChunkPool.round(st.unitBytes), what: `units of row ${st.ptr}` });
  }
  for (const m of eco.members as unknown as Member[]) {
    const c = m.creature, slot = c.kernelSlot, row = c.resident.ptr;
    const dOut = dv.getInt32(bank.descPtr + (slot << L.B_DESC_SHIFT) + L.B_OUTPUT, true);
    must(dv.getInt32(row + L.R_OUT, true) === dOut, () => `row ${row} and its descriptor disagree on the output`); // the row, the descriptor and the bank's index agree
    must(bank.outputAt(slot) * 4 === dOut, () => `bank index and descriptor disagree on the output of slot ${slot}`);
    const nOut = c.brain.sizes[c.brain.sizes.length - 1]!;
    must(dOut === bank.outPtr[slot] && bank.outBytes[slot] === ((nOut + 3) & ~3) * 4, () => `output of slot ${slot} disagrees with its descriptor`);
    must(c.resident.unitBytes >= 8 * dv.getInt32(row + L.R_UNIT_COUNT, true), () => `row ${row} holds fewer unit bytes than units`);
  }
  return accountPool(pool.stats, live);
}

// Births, deaths, uploads of mixed shapes (0 to 4 memory units, so 2 to 6 more outputs) and structural mutation in the births; returns the hash of every tick.
function churn(eco: Ecosystem, ticks: number, check: boolean): { hashes: number[]; pooled: number; overflow: number; chunks: number } {
  const rng = createRng(11);
  const cfg = config(1);
  const hashes: number[] = [];
  let pooled = 0, overflow = 0;
  for (let t = 0; t < ticks; t++) {
    if (t % 3 === 0) {
      const plan = { rayCount: 1 + rng.int(16), raySpread: rng.range(0.3, 6), rayLength: rng.range(40, 300), hiddenLayers: rng.int(3) === 0 ? [4 + rng.int(8), 3 + rng.int(6)] : [4 + rng.int(8)], memoryShort: rng.int(3), memoryLong: rng.int(3) };
      eco.insertCreature({ genome: randomGenome(layerSizes(cfg, plan), rng), plan, x: rng.range(50, 1700), y: rng.range(50, 1100), hue: 10, name: "t" });
    }
    eco.step();
    if (check && t % 4 === 0) {
      const r = checkSmall(eco);
      pooled = Math.max(pooled, r.pooled); overflow = Math.max(overflow, r.overflow);
    }
    hashes.push(stateHash(eco).hash);
  }
  return { hashes, pooled, overflow, chunks: kernelsOf(eco).brains.small.stats.chunks };
}

const TICKS = 160;
const withCap = (chunks: number, population = 90) => withSmallCap(config(1, population), chunks);

describe.skipIf(!wasmAvailable())("small vector pool (outputs and memory units)", () => {
  it("keeps every live output and unit block apart and accounted for through churn, and the world equals the same world with every block from the arena (cap 0) tick for tick", () => {
    const reference = churn(new Ecosystem(config(1), null, { kernels: withCap(0) }), TICKS, true);
    expect(reference.pooled).toBe(0); // cap 0: every block comes from the arena
    expect(reference.chunks).toBe(0);
    const pooled = churn(new Ecosystem(config(1)), TICKS, true);
    expect(pooled.pooled).toBeGreaterThan(100);
    expect(pooled.overflow).toBe(0);
    expect(pooled.chunks).toBeGreaterThan(0);
    expect(pooled.hashes).toEqual(reference.hashes);
  });

  it("gives the same world with the cap at one chunk, pooled and arena blocks mixed (a crowd of 1,200 needs more than one 64 KB chunk)", () => {
    const run = (chunks: number) => churn(new Ecosystem(config(1, 1200), null, { kernels: withCap(chunks, 1200) }), 60, chunks === 1);
    const reference = run(0);
    const capped = run(1);
    expect(capped.chunks).toBe(1);
    expect(capped.pooled).toBeGreaterThan(1000);
    expect(capped.overflow).toBeGreaterThan(0);
    expect(capped.hashes).toEqual(reference.hashes);
  });

  // Uploads of shapes that change every round go into the slots of the dead (a spare is reused with another shape), so outputs and units are freed and taken again at other sizes.
  // A block that is not given back makes the pool's bump position grow for ever; given back, it settles.
  it("uploads of mixed shapes into reused slots keep every output and unit block apart and accounted for, and the pool stops growing", () => {
    const cfg = config(1);
    Object.assign(cfg.eco, { agingStart: 0.3, agingRate: 40, initialPopulation: 0 });
    const eco = new Ecosystem(cfg);
    const rng = createRng(5);
    const bump: number[] = [];
    const pool = kernelsOf(eco).brains.small;
    for (let round = 0; round < 14; round++) {
      for (let i = 0; i < 12; i++) {
        const plan = { rayCount: 4, raySpread: 2, rayLength: 100, hiddenLayers: [6], memoryShort: (i + round) % 3, memoryLong: (i * round) % 3 };
        eco.insertCreature({ genome: randomGenome(layerSizes(cfg, plan), rng), plan, x: 100 + 40 * i, y: 100 + 30 * (round % 8), hue: 10, name: "u" });
      }
      for (let t = 0; t < 12; t++) eco.step();
      checkSmall(eco);
      const p = pool.stats;
      bump.push(p.chunks * POOL_CHUNK_BYTES - (p.end - p.at));
    }
    expect(eco.deaths).toBeGreaterThan(100); // the slots are reused
    expect(bump[13]! - bump[7]!).toBeLessThan(1024); // settled: seven rounds with no block leaked would add several KB (without reuse it grew about 700 bytes a round)
  });

  it("is empty after a reset, memory equals fresh kernels, and a world on the reset kernels equals one on fresh kernels", () => {
    const eco = new Ecosystem(config(1));
    churn(eco, TICKS, false);
    const used = ecoKernels(eco);
    const bank = internalsOf(used).brains;
    expect(bank.small.stats.chunks).toBeGreaterThan(0);
    used.reset(config(1));
    expect(bank.small.stats.chunks).toBe(0);
    expect(bank.small.stats.overflow.size).toBe(0);
    expect(bank.small.stats.free.filter((l) => l && l.length > 0)).toHaveLength(0);
    expect(bank.outPtr.filter((p) => p !== undefined)).toHaveLength(0);
    expectFreshMemory(new Uint8Array(bank.memory.buffer), new Uint8Array(internalsOf(SenseKernels.create(config(1), 64)!).brains.memory.buffer).slice());
    const reused = churn(new Ecosystem(config(2), null, { kernels: used }), 100, true);
    const clean = churn(new Ecosystem(config(2)), 100, true);
    expect(reused.hashes).toEqual(clean.hashes);
  });

  // The bank and the resident rows without an ecosystem: slots set, resized and released at random, rows given, grown and dropped, so every release path runs (an ecosystem keeps its dead for reuse).
  for (const cap of [128, 1]) {
    it(`keeps outputs and units intact and accounted for through random set, resize, release and fitUnits on a bank (cap ${cap} chunks)`, () => {
      const bank = WasmBrainBank.createSync()!;
      bankOf(bank).smallChunks = cap;
      bank.reset();
      const store = new ResidentStore(bank);
      const rng = createRng(21 + cap);
      const SLOTS = 400;
      const mark = (slot: number, gen: number) => 1000 * slot + gen; // what slot's output and units hold; changes whenever they are rewritten
      const slotGen: (number | undefined)[] = Array.from({ length: SLOTS }, () => undefined);
      const slotOut: number[] = Array.from({ length: SLOTS }, () => 0);
      const rowOf: (ReturnType<ResidentStore["add"]> | undefined)[] = Array.from({ length: SLOTS }, () => undefined);
      const rowCount: number[] = Array.from({ length: SLOTS }, () => 0);
      let sawOverflow = false;
      const verify = () => {
        const f32 = bank.f32;
        const live: Live[] = [];
        const b = bankOf(bank);
        for (let s2 = 0; s2 < SLOTS; s2++) {
          if (slotGen[s2] !== undefined) {
            const at = bank.outputAt(s2);
            for (let i = 0; i < slotOut[s2]!; i++) must(f32[at + i] === mark(s2, slotGen[s2]!) + i, () => `output ${i} of slot ${s2} changed`);
            live.push({ ptr: b.outPtr[s2]!, bytes: b.outBytes[s2]!, what: `output ${s2}` });
          }
          const r = rowOf[s2];
          if (r) {
            const u = r.units;
            must(u.length === rowCount[s2], () => `row of slot ${s2} lost units`);
            for (let i = 0; i < u.length; i++) must(u[i] === mark(s2, 7) + i, () => `unit ${i} of slot ${s2} changed`);
          }
        }
        for (const st of statesOf(store)) {
          if (st.unitBytes === 0) continue;
          live.push({ ptr: new DataView(bank.memory.buffer).getInt32(st.ptr + L.R_UNITS, true), bytes: ChunkPool.round(st.unitBytes), what: `units row ${st.ptr}` });
        }
        if (accountPool(b.small.stats, live).overflow > 0) sawOverflow = true;
      };
      for (let step = 0; step < 3000; step++) {
        const s2 = rng.int(SLOTS);
        const op = rng.int(5);
        if (op <= 1) { // set (a new brain or another shape over a living slot): outputs 1 to 200 floats, so up to 800 bytes
          const nOut = 1 + (rng.int(3) === 0 ? rng.int(200) : rng.int(12));
          const sizes = [6, 5, nOut];
          bank.set(s2, sizes, randomGenome(sizes, rng));
          const gen = step + 1;
          slotGen[s2] = gen; slotOut[s2] = nOut;
          const at = bank.outputAt(s2);
          for (let i = 0; i < nOut; i++) bank.f32[at + i] = mark(s2, gen) + i;
        } else if (op === 2) { // release
          if (slotGen[s2] !== undefined) { bank.release(s2); slotGen[s2] = undefined; }
        } else if (op === 3) { // a row grows its units, or gets some
          const count = rng.int(11);
          let r = rowOf[s2];
          if (!r) r = rowOf[s2] = store.add();
          r.fitUnits(Math.max(count, rowCount[s2]!), 1); // never fewer: fitUnits only grows its block
          rowCount[s2] = Math.max(count, rowCount[s2]!);
          const u = r.units;
          for (let i = 0; i < u.length; i++) u[i] = mark(s2, 7) + i;
        } else if (rowOf[s2]) { // the row is dropped
          store.release(rowOf[s2]!); rowOf[s2] = undefined; rowCount[s2] = 0;
        }
        if (step % 50 === 0) verify();
      }
      verify();
      if (cap === 1) expect(sawOverflow).toBe(true);
    });
  }
});
