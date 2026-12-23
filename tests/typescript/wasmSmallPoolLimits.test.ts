import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { restoreState, saveState } from "../../src/typescript/src/sim/ecoState.ts";
import { layerSizes, randomGenome } from "../../src/typescript/src/sim/brain.ts";
import { createRng } from "../../src/typescript/src/sim/rng.ts";
import { wasmAvailable } from "../../src/typescript/src/sim/wasm/loader.ts";
import { WasmBrainBank } from "../../src/typescript/src/sim/wasm/brainKernel.ts";
import { ResidentStore } from "../../src/typescript/src/sim/wasm/resident.ts";
import { kernelsOf, seq, stateHash, withSmallCap } from "./wasmPools.ts";

// Brain outputs and memory units in the small pool at the SAVE limits (64 + 64 memory units: 130 outputs of 528 bytes, 128 units of 1 KB, hidden layer of 512),
// with eco.thinkEvery above 1 across a save and a restore, and the zeroing a reused block must give. Companion of wasmSmallPool.test.ts, same reference: cap 0 sends every block to the arena.
const config = (thinkEvery = 1) => {
  const c = structuredClone(DEFAULT_ECO_CONFIG);
  c.seed = 3;
  c.world = { ...c.world, width: 1800, height: 1200, foodDensity: 1.5, respawn: true };
  Object.assign(c.eco, { initialPopulation: 16, maxPopulation: 60, birthReserve: 10, structuralRate: 0.8, planDrift: 0.03, rayCountRange: [1, 4], hiddenRange: [4, 512], memoryRange: [63, 64], aging: true, agingStart: 1, agingRate: 12, foundersVary: true, birthEnergyRange: [20, 40], birthCostRange: [8, 15], birthCooldownRange: [1, 3], foodRegrow: 0.6, foodMaxDensity: 2, thinkEvery });
  c.creature = { ...c.creature, startEnergy: 30 };
  return c;
};

// The founders and their children sit at the save limits (hiddenRange and memoryRange above: up to 64 + 64 units, a hidden layer up to 512); an upload every second tick
// adds a small brain (the upload limits: 0 to 8 + 0 to 8 units, up to 32 neurons), so the slots of the dead are reused with other shapes both ways.
function upload(eco: Ecosystem, rng: ReturnType<typeof createRng>): void {
  const plan = { rayCount: 1 + rng.int(4), raySpread: rng.range(0.3, 6), rayLength: rng.range(40, 300), hiddenLayers: [1 + rng.int(32)], memoryShort: rng.int(9), memoryLong: rng.int(9) };
  eco.insertCreature({ genome: randomGenome(layerSizes(config(), plan), rng), plan, x: rng.range(50, 1700), y: rng.range(50, 1100), hue: 10, name: "t" });
}
// The same driver for every run: a tick range of the scenario, so a run can be cut in two at a save.
function drive(eco: Ecosystem, rng: ReturnType<typeof createRng>, from: number, to: number): { hashes: number[]; maxOut: number; maxUnits: number } {
  const hashes: number[] = [];
  let maxOut = 0, maxUnits = 0;
  for (let t = from; t < to; t++) {
    if (t % 2 === 0) upload(eco, rng);
    eco.step();
    const s = stateHash(eco);
    hashes.push(s.hash); maxOut = Math.max(maxOut, s.maxOut); maxUnits = Math.max(maxUnits, s.maxUnits);
  }
  return { hashes, maxOut, maxUnits };
}

// Cap 0 only shows that results do not depend on addresses. These digests tie them to the layout without pools (outputs at the block tails, units in 256-byte arena blocks).
// Red after an intended change of the simulation (tuning, engine, scoring): pin both values again from this scenario, on a build where cap 0 equals cap 128 in the first test.
const PINNED = { churn: 1934568676, think: -1513875438 }; // origin: development 3ca6e11f, this file's scenario, `seq(hashes)` of the two runs in the last test

describe.skipIf(!wasmAvailable())("small vector pool at the save limits and with thinkEvery", () => {
  it("equals the world with every block from the arena (cap 0) tick for tick with 130 outputs, 128 units and a hidden layer of 512 born, resized, dying and reused", () => {
    const TICKS = 300;
    const run = (chunks: number) => {
      const eco = new Ecosystem(config(), null, { kernels: withSmallCap(config(), chunks) });
      const r = drive(eco, createRng(4), 0, TICKS);
      return { ...r, deaths: eco.deaths, births: eco.births, chunks: kernelsOf(eco).brains.small.stats.chunks };
    };
    const reference = run(0);
    expect(reference.chunks).toBe(0);
    expect(reference.maxOut).toBe(130); // the save limit really is reached, and the world churns around it
    expect(reference.maxUnits).toBe(128);
    expect(reference.deaths).toBeGreaterThan(40);
    expect(reference.births).toBeGreaterThan(20);
    for (const cap of [128, 1]) {
      const pooled = run(cap);
      expect(pooled.chunks, `cap ${cap}`).toBeGreaterThan(0);
      expect(pooled.hashes, `cap ${cap}`).toEqual(reference.hashes);
    }
  }, 60_000);

  it("thinkEvery 3 gives the same world through a save and a restore in the middle as without, and as the world with every block from the arena (cap 0)", () => {
    const TICKS = 200, CUT = 101; // not a multiple of 3: creatures are mid-cycle, holding outputs from an earlier tick
    const whole = (chunks: number) => drive(new Ecosystem(config(3), null, { kernels: withSmallCap(config(3), chunks) }), createRng(8), 0, TICKS);
    const reference = whole(0);
    const plain = whole(128);
    expect(plain.hashes).toEqual(reference.hashes);
    expect(plain.maxUnits).toBeGreaterThan(60);

    const rng = createRng(8);
    const first = new Ecosystem(config(3), null, { kernels: withSmallCap(config(3), 128) });
    const head = drive(first, rng, 0, CUT);
    const saved = JSON.parse(JSON.stringify(saveState(first)));
    expect(saved.creatures.outputs).toBeDefined(); // thinkEvery above 1 saves the outputs it keeps between thinks
    const restored = restoreState(saved);
    expect(kernelsOf(restored).brains.small.stats.chunks).toBeGreaterThan(0); // the restore builds its own kernels and places the creatures in their pool
    expect(JSON.parse(JSON.stringify(saveState(restored)))).toEqual(saved); // outputs and units came back as values
    const tail = drive(restored, rng, CUT, TICKS);
    expect(kernelsOf(restored).brains.small.stats.chunks).toBeGreaterThan(0);
    expect([...head.hashes, ...tail.hashes]).toEqual(reference.hashes);
  }, 60_000);

  // After every set() a slot's output reads zero over pad4(nOut) floats.
  // fitUnits zeroes the first `count` units on every call, whether it took a new block or kept its own. Units past count are not cleared.
  it("a reused output block reads zero after set, and a reused units block reads zero after fitUnits", () => {
    const bank = WasmBrainBank.createSync()!;
    const store = new ResidentStore(bank);
    const rng = createRng(2);
    const sizes = [6, 5, 7]; // 7 outputs: the block holds 8 floats
    const dirty = (slot: number, n: number) => { const at = bank.outputAt(slot); for (let i = 0; i < n; i++) bank.f32[at + i] = 123 + i; };
    const zero = (slot: number, n: number) => { const at = bank.outputAt(slot); for (let i = 0; i < n; i++) expect(bank.f32[at + i], `output float ${i}`).toBe(0); };
    // same size over the same slot
    bank.set(0, sizes, randomGenome(sizes, rng));
    dirty(0, 8);
    bank.set(0, sizes, randomGenome(sizes, rng));
    zero(0, 8);
    // another size over the same slot (the block is freed and another taken)
    dirty(0, 8);
    bank.set(0, [6, 5, 12], randomGenome([6, 5, 12], rng));
    zero(0, 12);
    // a block freed by a released slot and taken by another slot
    bank.set(1, sizes, randomGenome(sizes, rng));
    dirty(1, 8);
    bank.release(1);
    bank.set(2, sizes, randomGenome(sizes, rng));
    zero(2, 8);
    // units: the same row asked again, a row taking the block of a dropped one, and a grown row
    const a = store.add();
    a.fitUnits(5, 1);
    a.units.fill(9);
    a.fitUnits(5, 1);
    expect([...a.units]).toEqual([0, 0, 0, 0, 0]);
    a.units.fill(9);
    a.fitUnits(3, 1);
    expect([...a.units]).toEqual([0, 0, 0]);
    a.units.fill(9);
    a.dropUnits();
    const b = store.add();
    b.fitUnits(5, 1);
    expect([...b.units]).toEqual([0, 0, 0, 0, 0]);
    b.units.fill(9);
    b.fitUnits(9, 1); // grows: the old block is freed and a bigger one taken
    expect([...b.units]).toEqual(Array(9).fill(0));
  });

  // Compares the pool with a build that has none (see PINNED), so a change that moves a value whatever the cap fails here too.
  it("the churned worlds (save-limit shapes; thinkEvery 3) give the digests computed on development before the pool", () => {
    const digest = (thinkEvery: number, ticks: number, seed: number) => seq(drive(new Ecosystem(config(thinkEvery)), createRng(seed), 0, ticks).hashes);
    expect({ churn: digest(1, 300, 4), think: digest(3, 200, 8) }).toEqual(PINNED);
  }, 60_000);
});
