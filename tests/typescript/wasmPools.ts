import type { EcoConfig } from "../../src/typescript/src/sim/ecoConfig.ts";
import type { Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { POOL_CHUNK_BYTES, type ChunkPool, type PoolStats } from "../../src/typescript/src/sim/wasm/chunkPool.ts";
import { LAYOUT as L } from "../../src/typescript/src/sim/wasm/layout.ts";
import { WasmBrainBank } from "../../src/typescript/src/sim/wasm/brainKernel.ts";
import { SenseKernels } from "../../src/typescript/src/sim/wasm/senseKernels.ts";
import type { MemberTable } from "../../src/typescript/src/sim/memberTable.ts";
import type { ResidentState } from "../../src/typescript/src/sim/wasm/resident.ts";

// What the pool tests share (wasmSmallPool, wasmSmallPoolLimits, wasmTablePool, wasmReset). The private fields of the pools and kernels are read only here (apart from the row and slot objects the tests build themselves), so a rename breaks one file.
export { POOL_CHUNK_BYTES };

export interface Bank {
  memory: WebAssembly.Memory; f32: Float32Array; descPtr: number; arena: { high: number };
  outPtr: (number | undefined)[]; outBytes: number[]; rayPtr: (number | undefined)[];
  small: ChunkPool; tables: ChunkPool; smallChunks: number; tableChunks: number;
  blocks: { ptr(slot: number): number | undefined }; outputAt(slot: number): number;
}
export interface State { ptr: number; unitBytes: number }
export interface Kernels { brains: Bank; senser: { bank: Bank; tables: Map<number, Table>; slotTable: (Table | undefined)[] }; store: { states: State[] } }
export interface Table { bits: Uint32Array; ptr: number; bytes: number; refs: number; next: Table | undefined }
export interface Member { id: number; creature: { kernelSlot: number; brain: { sizes: readonly number[] }; resident: { ptr: number; unitBytes: number } } }
export const kernelsOf = (eco: Ecosystem): Kernels => (eco as unknown as { kernels: Kernels }).kernels;
export const internalsOf = (kernels: SenseKernels): Kernels => kernels as unknown as Kernels;
export const ecoKernels = (eco: Ecosystem): SenseKernels => (eco as unknown as { kernels: SenseKernels }).kernels;
export const rowAddress = (row: unknown): number => (row as { ptr: number }).ptr; // a ResidentState's byte address
export const unitBytesOf = (row: unknown): number => (row as { unitBytes: number }).unitBytes;
export const statesOf = (store: unknown): State[] => (store as { states: State[] }).states;
export const freeRowsOf = (store: unknown): ResidentState[] => (store as { free: ResidentState[] }).free; // the released rows, a min-heap by address
export const tableOf = (eco: Ecosystem): MemberTable => (eco as unknown as { table: MemberTable }).table;
export const sparesOf = (eco: Ecosystem): Member[][] => (eco as unknown as { spare: { lists: Member[][] } }).spare.lists; // the dead kept for reuse, per species
export const bankOf = (bank: WasmBrainBank): Bank => bank as unknown as Bank;
export const exportsOf = (kernel: unknown): unknown => (kernel as { exports: unknown }).exports; // the shared instance of a crowd or members kernel

// Kernels whose pools are capped at `small` and `tables` chunks. Past a cap the blocks come from the arena (0 sends everything there). The caps are read when the Ecosystem resets the kernels.
export function withSmallCap(config: EcoConfig, small: number, tables = small): SenseKernels {
  const kernels = SenseKernels.create(config, 64)!;
  internalsOf(kernels).brains.smallChunks = small;
  internalsOf(kernels).brains.tableChunks = tables;
  return kernels;
}

// A failed check throws at once; expect() in an inner loop costs most of a pool test's time.
export function must(ok: boolean, what: () => string): void {
  if (!ok) throw new Error(what());
}

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);
let H = 0;
const mix = (v: number): void => { f64[0] = v; H = (Math.imul(H ^ u32[0]!, 0x9e3779b1) + u32[1]!) | 0; };
// Everything a kernel reads or writes per creature, by value (no address): the row's numbers, the memory units, the output vector, the layer sizes. Also the largest output and unit count seen.
export function stateHash(eco: Ecosystem): { hash: number; maxOut: number; maxUnits: number } {
  const dv = new DataView(kernelsOf(eco).brains.memory.buffer);
  H = eco.tick; mix(eco.births); mix(eco.deaths);
  let maxOut = 0, maxUnits = 0;
  for (const m of eco.members as unknown as Member[]) {
    const row = m.creature.resident.ptr, sizes = m.creature.brain.sizes;
    mix(m.id);
    for (let o = 0; o < L.R_OUT; o += 8) mix(dv.getFloat64(row + o, true));
    const units = dv.getInt32(row + L.R_UNITS, true), count = dv.getInt32(row + L.R_UNIT_COUNT, true);
    for (let u = 0; u < count; u++) mix(dv.getFloat64(units + 8 * u, true));
    const out = dv.getInt32(row + L.R_OUT, true), nOut = sizes[sizes.length - 1]!;
    for (let o = 0; o < nOut; o++) mix(dv.getFloat32(out + 4 * o, true));
    for (const s of sizes) mix(s);
    maxOut = Math.max(maxOut, nOut); maxUnits = Math.max(maxUnits, count);
  }
  return { hash: H, maxOut, maxUnits };
}
export const seq = (hs: number[]): number => hs.reduce((h, v) => (Math.imul(h ^ v, 0x9e3779b1) + 1) | 0, 0);

export interface Live { ptr: number; bytes: number; what: string }
// The live blocks do not overlap, the free lists hold no live or repeated block, and live blocks, free entries and the unused tail account for the chunks. A chunk loses less than the largest block
// (live or free) at its tail, when a block does not fit it.
// Returns how many of the live blocks the pool holds in its chunks and how many it took from the arena past its cap; only the first are checked against the chunks.
export function accountPool(pool: PoolStats, all: Live[]): { pooled: number; overflow: number } {
  const live = all.filter((l) => l.bytes > 0 && !pool.overflow.has(l.ptr)); // a block of 0 bytes (a zero-ray table) owns nothing and may share its address with a neighbour
  live.sort((a, b) => a.ptr - b.ptr);
  for (let i = 1; i < live.length; i++) must(live[i - 1]!.ptr + live[i - 1]!.bytes <= live[i]!.ptr, () => `${live[i - 1]!.what} at ${live[i - 1]!.ptr} overlaps ${live[i]!.what} at ${live[i]!.ptr}`);
  const seen = new Set<number>();
  let freeBytes = 0, largest = live.reduce((a, l) => Math.max(a, l.bytes), 0);
  pool.free.forEach((list, units) => {
    if (!list || units === 0) return; // 0 bytes: a zero-ray table owns nothing
    if (list.length > 0) largest = Math.max(largest, units * 16);
    for (const p of list) {
      must(!seen.has(p), () => `freed twice: ${p}`);
      must(!pool.overflow.has(p), () => `free entry ${p} is also an arena block`);
      seen.add(p);
      freeBytes += units * 16;
      let lo = 0, hi = live.length; // the first live block at or after p, and the one before it, are the only ones that can overlap the free entry
      while (lo < hi) { const mid = (lo + hi) >> 1; if (live[mid]!.ptr < p) lo = mid + 1; else hi = mid; }
      must(lo === live.length || live[lo]!.ptr >= p + units * 16, () => `free entry ${p} holds the start of ${live[lo]!.what}`);
      must(lo === 0 || live[lo - 1]!.ptr + live[lo - 1]!.bytes <= p, () => `free entry ${p} lies in ${live[lo - 1]!.what}`);
    }
  });
  const accounted = live.reduce((a, l) => a + l.bytes, 0) + freeBytes + (pool.end - pool.at);
  must(accounted <= pool.chunks * POOL_CHUNK_BYTES, () => `${accounted} bytes accounted in ${pool.chunks} chunks`);
  must(pool.chunks * POOL_CHUNK_BYTES - accounted <= pool.chunks * largest, () => `a leak: ${pool.chunks * POOL_CHUNK_BYTES - accounted} bytes of ${pool.chunks} chunks are neither live, free nor the tail (largest block ${largest})`);
  const arenaLive = all.filter((l) => pool.overflow.has(l.ptr)).length;
  must(pool.overflow.size === arenaLive, () => `the pool holds ${pool.overflow.size} arena blocks and the owners ${arenaLive}`);
  return { pooled: live.length, overflow: arenaLive };
}

// Kernel memory after a reset: the bytes of fresh kernels, then zeros.
export function expectFreshMemory(used: Uint8Array, fresh: Uint8Array): void {
  expect(used.byteLength).toBeGreaterThanOrEqual(fresh.byteLength);
  expect(used.subarray(0, fresh.byteLength)).toEqual(fresh);
  expect(used.subarray(fresh.byteLength).every((b) => b === 0)).toBe(true);
}
