import { compiled, wasmAvailable } from "../wasm/loader.ts";
import { MLP_WASM_BASE64 } from "./mlpKernel.generated.ts";

// The WebAssembly twin of MlpBatch's layers (mlpBatch.wat). One instance per SparseRows (one per PPO update): the sparse input and both nets'
// batch buffers live in its memory, bump-allocated, and go with it. create gives null where WebAssembly SIMD is missing or disabled (setWasmDisabled),
// and the JS loops run instead, with the same numbers.

export interface MlpExports extends WebAssembly.Exports {
  mem: WebAssembly.Memory;
  first(nOut: number, count: number, hidden: number, wT: number, bias: number, idx: number, vals: number, from: number, to: number, dst: number, m: number): void;
  backFirst(nOut: number, rows: number, wt: number, gb: number, d: number, idx: number, vals: number, from: number, to: number, m: number): void;
  dense(nIn: number, nOut: number, count: number, hidden: number, wT: number, bias: number, x: number, dst: number, m: number): void;
  backDense(nIn: number, nOut: number, rows: number, W: number, g: number, gb: number, d: number, x: number, back: number, m: number): void;
}

const PAGE = 65536;
const MAX_BYTES = 2 ** 31 - 16; // the int32 pointers of the kernel calls stay positive
const text = atob(MLP_WASM_BASE64);
const BYTES = new Uint8Array(text.length);
for (let i = 0; i < text.length; i++) BYTES[i] = text.charCodeAt(i);
let valid: boolean | undefined;

export class MlpKernel {
  readonly x: MlpExports;
  private top = 0;

  private constructor(x: MlpExports) {
    this.x = x;
  }

  static create(): MlpKernel | null {
    if (!wasmAvailable()) return null;
    valid ??= WebAssembly.validate(BYTES);
    if (!valid) return null;
    try {
      return new MlpKernel(new WebAssembly.Instance(compiled(BYTES), {}).exports as MlpExports);
    } catch {
      return null;
    }
  }

  // Frees every block (the memory keeps its size and old contents), so the instance can be used again.
  reset(): void {
    this.top = 0;
  }

  // The memory's buffer; it is replaced (every view goes stale) when an alloc grows the memory.
  get buffer(): ArrayBuffer {
    return this.x.mem.buffer;
  }

  // A 16-byte aligned block of bytes; the memory grows by at least an eighth when it is short. Throws a RangeError past 2 GB (the pointers are int32) or when the grow fails.
  alloc(bytes: number): number {
    const ptr = this.top;
    const top = Math.ceil((ptr + bytes) / 16) * 16;
    if (!(top <= MAX_BYTES)) throw new RangeError("kernel memory limit");
    const have = this.x.mem.buffer.byteLength;
    if (top > have) this.x.mem.grow(Math.ceil((Math.min(MAX_BYTES, Math.max(top, have + have / 8)) - have) / PAGE));
    this.top = top;
    return ptr;
  }
}
