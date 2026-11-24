import { MlpBatch, SparseRows } from "./mlpBatch.ts";
import { Adam, clipNorm } from "./ppo.ts";
import type { AdamState } from "./ppo.ts";

// The critic's half of a PPO update on a second thread (R1). The policy and the critic only share the observations and the minibatch order,
// so while the caller runs the policy's forward, backward and loss, the helper runs the critic's forward, backward and gradient clip; the caller then
// says whether the minibatch steps, and the helper's Adam step runs while the caller steps the policy. Every operation is the one Ppo.update does, in the same order per net,
// so the weights are bit-identical. The two sides talk through shared memory and Atomics (the caller blocks inside the synchronous update).

// Int32 slots of the control block.
const CMD_SEQ = 0; // caller: number of commands posted
const TAKEN = 1; // helper: commands read
const ACK = 2; // helper: commands whose gradient is ready (FINISH: done)
const CODE = 3; // 1 run a minibatch, 2 finish
const APPLY = 4; // what to do with the previous minibatch's gradient first: 0 nothing, 1 Adam step
const START = 5;
const END = 6;
const OK = 7; // the critic gradient is finite
const FAIL = 8; // the helper threw
const ADAM_T = 9;
const WAIT_MS = 600_000;

export interface CriticBegin {
  ctrl: SharedArrayBuffer; // Int32 x 16
  norm: SharedArrayBuffer; // Float64 x 1: the gradient norm before clipping
  order: SharedArrayBuffer; // Int32 x n: the epoch's sample order
  outP: SharedArrayBuffer; // Float32: the trained weights, written at finish
  outM: SharedArrayBuffer; // Float64: Adam moments, written at finish
  outV: SharedArrayBuffer;
  sizes: number[]; stride: number; n: number; cap: number; useNorm: boolean; mu: number; sdR: number; lr: number;
  obs: Float32Array; ret: Float64Array; params: Float32Array; adam: AdamState;
}

export interface CriticPort {
  post(msg: CriticBegin): void;
  close(): void;
}

// Helper side: runs one update's critic work, blocking on the control block until FINISH.
export function criticHelperRun(b: CriticBegin): void {
  const ctrl = new Int32Array(b.ctrl);
  const normOut = new Float64Array(b.norm);
  const order = new Int32Array(b.order);
  try {
    const params = Float32Array.from(b.params);
    const adam = new Adam(params.length, b.lr);
    adam.load(b.adam);
    const net = new MlpBatch(b.sizes, 1, b.cap);
    const sp = new SparseRows(b.obs, b.n, b.stride);
    const g = new Float64Array(params.length);
    const rec = { norm: 0 };
    let seen = 0;
    for (;;) {
      while (Atomics.load(ctrl, CMD_SEQ) === seen) Atomics.wait(ctrl, CMD_SEQ, seen, WAIT_MS);
      seen = Atomics.load(ctrl, CMD_SEQ);
      const code = ctrl[CODE]!, apply = ctrl[APPLY]!, start = ctrl[START]!, end = ctrl[END]!;
      Atomics.store(ctrl, TAKEN, seen);
      Atomics.notify(ctrl, TAKEN);
      if (apply === 1) adam.step(params, g);
      if (code === 2) {
        new Float32Array(b.outP).set(params);
        const st = adam.save();
        new Float64Array(b.outM).set(st.m);
        new Float64Array(b.outV).set(st.v);
        Atomics.store(ctrl, ADAM_T, st.t);
      } else {
        const m = end - start;
        g.fill(0);
        net.forward(params, b.obs, b.stride, sp, order, start, m);
        const dV = net.outDelta, v = net.out;
        for (let s = 0; s < m; s++) {
          const i = order[start + s]!;
          dV[s] = v[s]! - (b.useNorm ? (b.ret[i]! - b.mu) / b.sdR : b.ret[i]!);
        }
        net.backward(params, b.obs, b.stride, sp, g);
        Atomics.store(ctrl, OK, clipNorm(g, m, rec) ? 1 : 0);
        normOut[0] = rec.norm;
      }
      Atomics.store(ctrl, ACK, seen);
      Atomics.notify(ctrl, ACK);
      if (code === 2) return;
    }
  } catch (e) {
    console.error("critic helper failed", e);
    Atomics.store(ctrl, FAIL, 1);
    Atomics.store(ctrl, ACK, -1);
    Atomics.notify(ctrl, ACK);
    Atomics.store(ctrl, TAKEN, -1);
    Atomics.notify(ctrl, TAKEN);
  }
}

// Caller side of one update.
export class CriticOffload {
  private ctrl: Int32Array<ArrayBufferLike> = new Int32Array(0);
  private normBuf: Float64Array<ArrayBufferLike> = new Float64Array(0);
  private order: Int32Array<ArrayBufferLike> = new Int32Array(0);
  private outP: Float32Array<ArrayBufferLike> = new Float32Array(0);
  private outM: Float64Array<ArrayBufferLike> = new Float64Array(0);
  private outV: Float64Array<ArrayBufferLike> = new Float64Array(0);
  private seq = 0;
  private readonly port: CriticPort;
  constructor(port: CriticPort) {
    this.port = port;
  }

  begin(job: Omit<CriticBegin, "ctrl" | "norm" | "order" | "outP" | "outM" | "outV">): void {
    const sab = (bytes: number): SharedArrayBuffer => new SharedArrayBuffer(bytes);
    const ctrl = sab(16 * 4), norm = sab(8), order = sab(job.n * 4), outP = sab(job.params.length * 4), outM = sab(job.adam.m.length * 8), outV = sab(job.adam.v.length * 8);
    this.ctrl = new Int32Array(ctrl);
    this.normBuf = new Float64Array(norm);
    this.order = new Int32Array(order);
    this.outP = new Float32Array(outP);
    this.outM = new Float64Array(outM);
    this.outV = new Float64Array(outV);
    this.seq = 0;
    this.port.post({ ...job, ctrl, norm, order, outP, outM, outV });
  }

  // The order of the epoch's samples; call between minibatches (after the last run's result was collected).
  setOrder(order: ArrayLike<number>): void {
    this.order.set(order as ArrayLike<number> as number[]);
  }

  private wait(idx: number, until: (v: number) => boolean): void {
    const c = this.ctrl;
    const t0 = Date.now();
    for (let v = Atomics.load(c, idx); !until(v); v = Atomics.load(c, idx)) {
      if (Atomics.load(c, FAIL)) throw new Error("critic helper failed");
      if (Date.now() - t0 > WAIT_MS) throw new Error("critic helper timed out");
      Atomics.wait(c, idx, v, 1000);
    }
  }

  private post(code: number, apply: number, start: number, end: number): void {
    const c = this.ctrl;
    this.wait(TAKEN, (v) => v === this.seq); // the helper has read the previous command
    c[CODE] = code; c[APPLY] = apply; c[START] = start; c[END] = end;
    Atomics.store(c, CMD_SEQ, ++this.seq);
    Atomics.notify(c, CMD_SEQ);
  }

  // Starts the critic's forward and backward on minibatch order[start ... end); `step` first applies the previous minibatch's Adam step.
  run(start: number, end: number, step: boolean): void {
    this.post(1, step ? 1 : 0, start, end);
  }

  // Waits for the gradient of the last run.
  collect(): { ok: boolean; norm: number } {
    this.wait(ACK, (v) => v === this.seq);
    return { ok: this.ctrl[OK] === 1, norm: this.normBuf[0]! };
  }

  // Ends the update (optionally stepping the last minibatch) and returns the trained weights and Adam state.
  finish(step: boolean): { params: Float32Array; adam: AdamState } {
    this.post(2, step ? 1 : 0, 0, 0);
    this.wait(ACK, (v) => v === this.seq);
    return { params: this.outP, adam: { m: Array.from(this.outM), v: Array.from(this.outV), t: this.ctrl[ADAM_T]! } };
  }

  close(): void {
    this.port.close();
  }
}
