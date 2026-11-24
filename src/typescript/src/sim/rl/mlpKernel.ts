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

  // The memory's buffer; it is replaced (every view goes stale) when an alloc grows the memory.
  get buffer(): ArrayBuffer {
    return this.x.mem.buffer;
  }

  // A 16-byte aligned block of bytes; the memory grows by at least an eighth when it is short.
  alloc(bytes: number): number {
    const ptr = this.top;
    this.top = (ptr + bytes + 15) & ~15;
    const have = this.x.mem.buffer.byteLength;
    if (this.top > have) this.x.mem.grow(Math.ceil((Math.max(this.top, have + have / 8) - have) / PAGE));
    return ptr;
  }
}
