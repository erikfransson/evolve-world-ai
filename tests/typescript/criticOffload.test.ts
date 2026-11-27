import { genomeLength } from "../../src/typescript/src/sim/brain.ts";
import { CriticOffload, FLAG_DEAD, FLAG_READY } from "../../src/typescript/src/sim/rl/criticOffload.ts";
import type { CriticPort } from "../../src/typescript/src/sim/rl/criticOffload.ts";
import { Adam } from "../../src/typescript/src/sim/rl/ppo.ts";
import { createCriticOffload } from "../../src/typescript/src/worker/criticHelper.ts";

const sizes = [4, 3, 1], n = 8;
const params = Float32Array.from({ length: genomeLength(sizes) }, (_, i) => Math.sin(i + 1) * 0.3);
const job = () => ({
  sizes, stride: 4, n, cap: n, useNorm: false, mu: 0, sdR: 1, lr: 0.01,
  obs: Float32Array.from({ length: n * 4 }, (_, i) => (i % 3 === 0 ? 0 : Math.cos(i))), ret: Float64Array.from({ length: n }, (_, i) => i / 4),
  params: Float32Array.from(params), adam: new Adam(params.length, 0.01).save(),
});
const order = Array.from({ length: n }, (_, i) => i);
const fake = (): CriticPort & { flags: SharedArrayBuffer } => ({ flags: new SharedArrayBuffer(16), post: () => {}, close: () => {} });

describe("critic helper liveness", () => {
  it("fails fast when the helper never starts", () => {
    const off = new CriticOffload(fake(), { readyMs: 100 });
    expect(() => off.begin(job())).toThrow(/did not start/);
  });

  it("fails fast when the helper is dead", () => {
    const port = fake();
    Atomics.store(new Int32Array(port.flags), FLAG_DEAD, 1);
    expect(() => new CriticOffload(port, { readyMs: 100 }).begin(job())).toThrow(/died/);
  });

  it("stops waiting for a command that a silent helper never reads", () => {
    const port = fake();
    const f = new Int32Array(port.flags);
    Atomics.store(f, FLAG_READY, 1);
    const off = new CriticOffload(port, { stallMs: 300 });
    off.begin(job());
    off.setOrder(order);
    off.run(0, n, false); // the first command posts at once; the helper (none here) never takes it
    expect(() => off.run(0, n, false)).toThrow(/not responding/);
  });

  describe("with a real helper thread", () => {
    const off = createCriticOffload();
    afterAll(() => off.close());
    const update = (): string => {
      off.begin(job());
      off.setOrder(order);
      off.run(0, n, false);
      const c = off.collect();
      const done = off.finish(c.ok);
      return JSON.stringify([c, Array.from(done.params), done.adam]);
    };

    it("is usable again after a caller left an update half done", { timeout: 30_000 }, () => {
      const first = update();
      off.begin(job()); // the caller throws here, with a command in flight and no finish
      off.setOrder(order);
      off.run(0, n, false);
      expect(update()).toBe(first);
    });
  });
});
