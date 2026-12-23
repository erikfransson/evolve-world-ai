// Blocks packed into 64 KB chunks of a kernel's memory, so the cold reads of a tick land on neighbouring lines and pages. Freed blocks are kept by size and reused first.
// The pool owns only the chunk list and the free lists. It is built with its owner's arena (in the owner's init()) and dropped with it, so a reset needs no call here.
// alloc() has no limit of its own: past the cap, or for a block larger than a chunk, the block comes from the arena itself, and release() sends it back there.
// The cap bounds the pool's memory on a public server. The free lists are exact 16-byte classes and give nothing back across classes, so a population that walks through many sizes
// would strand blocks without limit, while the arena's classes are coarser (256 bytes). Results do not depend on which allocator served a block.
// The cap counts chunks, with the freed blocks and unused tails inside them. Callers keep the byte count they asked for and give it back to release().

export const POOL_CHUNK_BYTES = 1 << 16;

export interface PoolStats { chunks: number; at: number; end: number; free: readonly (readonly number[] | undefined)[]; overflow: ReadonlySet<number> }

interface Backing {
  alloc(bytes: number): number;
  release(ptr: number, bytes: number): void;
}

export class ChunkPool {
  private chunks = 0;
  private at = 0;
  private end = 0;
  private readonly free: number[][] = []; // freed blocks by size in 16-byte units
  private readonly overflow = new Set<number>(); // blocks taken from the arena past the cap (or above a chunk), and not yet released

  private readonly arena: Backing;
  private readonly maxChunks: number;

  // Read-only view of the pool's books, for tests and diagnostics.
  get stats(): PoolStats {
    return { chunks: this.chunks, at: this.at, end: this.end, free: this.free, overflow: this.overflow };
  }

  static round(bytes: number): number {
    return (bytes + 15) & ~15;
  }

  constructor(arena: Backing, maxChunks: number) {
    this.arena = arena;
    this.maxChunks = maxChunks;
  }

  // The address of a block of bytes (rounded up to a multiple of 16, as release does). May grow the memory; a refusal leaves the pool and its records as they were.
  alloc(request: number): number {
    const bytes = ChunkPool.round(request);
    const held = this.free[bytes >> 4];
    if (held && held.length > 0) return held.pop()!;
    if (this.at + bytes > this.end) {
      if (this.chunks === this.maxChunks || bytes > POOL_CHUNK_BYTES) {
        const ptr = this.arena.alloc(bytes);
        this.overflow.add(ptr); // recorded only once the arena gave it
        return ptr;
      }
      this.at = this.arena.alloc(POOL_CHUNK_BYTES); // counted only once it is held, so a refused growth leaves the cap as it was
      this.end = this.at + POOL_CHUNK_BYTES;
      this.chunks++;
    }
    const ptr = this.at;
    this.at += bytes;
    return ptr;
  }

  release(ptr: number, request: number): void {
    if (this.overflow.delete(ptr)) this.arena.release(ptr, request);
    else (this.free[ChunkPool.round(request) >> 4] ??= []).push(ptr);
  }
}
