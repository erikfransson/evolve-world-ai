import { POOL_CHUNK_BYTES, ChunkPool } from "../../src/typescript/src/sim/wasm/chunkPool.ts";

// ChunkPool on its own, over a plain bump arena (no WebAssembly) that also takes blocks back.
const bump = () => {
  let top = 4096;
  const calls: number[] = [];
  const released: [number, number][] = [];
  return { calls, released, alloc: (bytes: number) => { calls.push(bytes); const at = top; top += bytes; return at; }, release: (ptr: number, bytes: number) => { released.push([ptr, bytes]); } };
};

describe("ChunkPool", () => {
  it("rounds sizes itself: a block of 24 bytes is 32 on alloc and on release, and is reused by 24 and 32 but not by 16", () => {
    const pool = new ChunkPool(bump(), 4);
    const a = pool.alloc(24);
    const b = pool.alloc(24);
    expect(b - a).toBe(32);
    pool.release(a, 24);
    expect(pool.alloc(16)).not.toBe(a);
    expect(pool.alloc(31)).toBe(a);
    pool.release(b, 32);
    expect(pool.alloc(17)).toBe(b);
  });

  it("takes a chunk from the arena only when the current one is full, and past the cap or above a chunk takes the block from the arena itself", () => {
    const arena = bump();
    const pool = new ChunkPool(arena, 2);
    for (let i = 0; i < POOL_CHUNK_BYTES / 1024; i++) expect(pool.alloc(1024)).toBeGreaterThan(0);
    expect(arena.calls).toEqual([POOL_CHUNK_BYTES]);
    expect(pool.alloc(1024)).toBeGreaterThan(0);
    expect(arena.calls).toEqual([POOL_CHUNK_BYTES, POOL_CHUNK_BYTES]);
    const big = pool.alloc(POOL_CHUNK_BYTES + 16); // above a chunk
    expect(arena.calls.at(-1)).toBe(POOL_CHUNK_BYTES + 16);
    expect(pool.stats.overflow.has(big)).toBe(true);
    for (let i = 1; i < POOL_CHUNK_BYTES / 1024; i++) pool.alloc(1024);
    const past = pool.alloc(1024); // both chunks used: the cap
    expect(arena.calls.at(-1)).toBe(1024);
    expect(pool.stats.overflow.has(past)).toBe(true);
    expect(pool.stats.chunks).toBe(2);
  });

  it("sends an arena block back to the arena on release, with the size asked for, and keeps a pooled block in its free list", () => {
    const arena = bump();
    const pool = new ChunkPool(arena, 0); // every block comes from the arena
    const a = pool.alloc(40);
    pool.release(a, 40);
    expect(arena.released).toEqual([[a, 40]]);
    expect(pool.stats.overflow.size).toBe(0); // the record goes with the release
    expect(pool.alloc(40)).not.toBe(a); // the arena block is not in the pool's free lists
    const chunked = new ChunkPool(arena, 1);
    const p = chunked.alloc(40);
    chunked.release(p, 40);
    expect(arena.released).toHaveLength(1);
    expect(chunked.alloc(40)).toBe(p);
  });

  it("counts a chunk only once the arena gave it: a refused growth leaves the cap as it was", () => {
    let refuse = true;
    const arena = bump();
    const pool = new ChunkPool({ alloc: (n) => { if (refuse) throw new RangeError("grow"); return arena.alloc(n); }, release: arena.release }, 1);
    expect(() => pool.alloc(64)).toThrow(/grow/);
    refuse = false;
    expect(pool.alloc(64)).toBeGreaterThan(0); // the single chunk of the cap is still available
  });

  it("records an arena block only once the arena gave it: a refusal past the cap leaves no entry", () => {
    let refuse = false;
    const arena = bump();
    const pool = new ChunkPool({ alloc: (n) => { if (refuse) throw new RangeError("grow"); return arena.alloc(n); }, release: arena.release }, 0);
    const a = pool.alloc(64);
    refuse = true;
    expect(() => pool.alloc(64)).toThrow(/grow/);
    expect([...pool.stats.overflow]).toEqual([a]);
    refuse = false;
    const b = pool.alloc(64);
    expect([...pool.stats.overflow]).toEqual([a, b]);
    expect(b).not.toBe(a);
  });
});
