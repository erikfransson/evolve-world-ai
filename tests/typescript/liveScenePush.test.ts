// @vitest-environment node
import { IdSlots } from "../../src/typescript/src/live/idSlots.ts";
import { LiveScene } from "../../src/typescript/src/live/scene.ts";
import type { CreatureFrame } from "../../src/typescript/src/live/protocol.ts";

// The push of LiveScene before IdSlots replaced its Map, copied as the reference: the scene state must match it after every frame.
const MIN_SPAN_MS = 100;
const MAX_SPAN_MS = 1200;
const SPAN_SLACK = 1.3;
const SPAN_EASE = 0.3;
class RefScene extends LiveScene {
  override push(f: CreatureFrame, nowMs: number): void {
    const s = this as any;
    f = { ...f, tick: s.unwrap(f.tick) };
    this.sample(nowMs);
    const prev = s.to;
    const v = this.views;
    if (prev) {
      const gap = Math.min(MAX_SPAN_MS, Math.max(MIN_SPAN_MS, nowMs - s.t0));
      s.gap = s.gap ? s.gap + SPAN_EASE * (gap - s.gap) : gap;
    }
    s.span = prev ? Math.min(MAX_SPAN_MS, SPAN_SLACK * s.gap) : MIN_SPAN_MS;
    s.fromTick = prev ? Math.min(s.displayTick, f.tick) : f.tick;
    if (s.fromX.length < f.count) {
      const size = Math.max(f.count, 2 * s.fromX.length);
      s.fromX = new Float32Array(size);
      s.fromY = new Float32Array(size);
      s.fromH = new Float32Array(size);
      s.appear = new Float64Array(size);
    }
    const shown = new Map<number, number>();
    for (let i = 0; i < v.count; i++) shown.set(v.ids[i]! >>> 0, i);
    const ghostUntil = new Map(s.ghosts.map((g: any) => [g.id, g.until]));
    for (let i = 0; i < f.count; i++) {
      const slot = shown.get(f.ids[i]!);
      if (slot !== undefined) {
        shown.delete(f.ids[i]!);
        s.fromX[i] = v.x[slot]!;
        s.fromY[i] = v.y[slot]!;
        s.fromH[i] = v.heading[slot]!;
        s.appear[i] = -Infinity;
      } else {
        s.fromX[i] = f.x[i]!;
        s.fromY[i] = f.y[i]!;
        s.fromH[i] = f.heading[i]!;
        s.appear[i] = prev ? Math.max(s.fromTick, f.tick - f.age[i]! / s.dt) : -Infinity;
      }
    }
    const ghosts: any[] = [];
    for (const [id, i] of shown) ghosts.push({ id, x: v.x[i]!, y: v.y[i]!, heading: v.heading[i]!, energy: v.energy[i]!, hue: v.hue[i]!, age: v.age[i]!, founder: v.founder[i]!, until: ghostUntil.get(id) ?? f.tick });
    s.ghosts = ghosts;
    s.to = f;
    s.t0 = nowMs;
    const need = f.count + ghosts.length;
    if (v.ids.length < need) {
      const size = Math.max(need, 2 * v.ids.length);
      v.ids = new Int32Array(size);
      v.x = new Float32Array(size);
      v.y = new Float32Array(size);
      v.heading = new Float32Array(size);
      v.energy = new Float32Array(size);
      v.hue = new Float32Array(size);
      v.age = new Float32Array(size);
      v.founder = new Int32Array(size);
      v.species = new Int32Array(size);
    }
    s.shownKey = -1;
    this.sample(nowMs);
  }
}

let seed = 1;
const rnd = (): number => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const ri = (n: number): number => Math.floor(rnd() * n);

// Frame of the given ids, in order; the other fields are random.
function frame(tick: number, ids: number[]): CreatureFrame {
  const n = ids.length;
  const f: CreatureFrame = {
    tick, count: n, ids: Uint32Array.from(ids), x: new Float32Array(n), y: new Float32Array(n), heading: new Float32Array(n), radius: new Float32Array(n),
    energyShare: new Float32Array(n), age: new Float32Array(n), hue: new Float32Array(n), founder: new Int32Array(n),
  };
  for (let i = 0; i < n; i++) {
    f.x[i] = rnd() * 60000;
    f.y[i] = rnd() * 37500;
    f.heading[i] = rnd() * 2 * Math.PI;
    f.energyShare[i] = rnd();
    f.age[i] = ri(40);
    f.hue[i] = rnd() * 360;
    f.founder[i] = ri(2 ** 32) | 0;
  }
  return f;
}

type Step = { ids: number[]; dtTicks: number; dtMs: number };
const step = (ids: number[]): Step => ({ ids, dtTicks: 18, dtMs: 200 });

// The server's order: swap-removes and appends only.
function serverLike(frames: number, start: number, grow: number, dieP: number): Step[] {
  let next = 1;
  let list: number[] = [];
  for (let i = 0; i < start; i++) list.push(next++);
  const out: Step[] = [];
  for (let k = 0; k < frames; k++) {
    for (let i = 0; i < list.length; i++) {
      if (rnd() < dieP) {
        list[i] = list[list.length - 1]!;
        list.pop();
        i--;
      }
    }
    const births = Math.floor(grow * (0.5 + rnd()));
    for (let b = 0; b < births; b++) list.push(next++);
    out.push({ ids: [...list], dtTicks: 12 + ri(12), dtMs: 150 + ri(120) });
  }
  return out;
}
const shuffle = (a: number[]): number[] => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = ri(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
};

function stateOf(sc: LiveScene): unknown {
  const s = sc as any;
  const v = sc.views;
  const upTo = (a: ArrayLike<number>, n: number): number[] => Array.from({ length: n }, (_, i) => a[i]!);
  const n = s.to?.count ?? 0;
  return {
    count: v.count, ids: upTo(v.ids, v.count), x: upTo(v.x, v.count), y: upTo(v.y, v.count), heading: upTo(v.heading, v.count),
    energy: upTo(v.energy, v.count), hue: upTo(v.hue, v.count), age: upTo(v.age, v.count), founder: upTo(v.founder, v.count), species: upTo(v.species, v.count),
    capacity: [v.ids.length, s.fromX.length], fromX: upTo(s.fromX, n), fromY: upTo(s.fromY, n), fromH: upTo(s.fromH, n), appear: upTo(s.appear, n),
    ghosts: s.ghosts, fromTick: s.fromTick, span: s.span, gap: s.gap, t0: s.t0, displayTick: s.displayTick, shownKey: s.shownKey, tick: sc.tick,
  };
}

function replay(steps: Step[], name: string): void {
  const a = new LiveScene();
  const b = new RefScene();
  let tick = 1000;
  let now = 5000;
  steps.forEach((st, k) => {
    tick += st.dtTicks;
    now += st.dtMs;
    const f = frame(tick, st.ids);
    a.push(f, now);
    b.push(f, now);
    expect(stateOf(a), `${name} frame ${k}`).toEqual(stateOf(b));
    const mid = now + st.dtMs / 2; // the renderer samples between frames
    expect(a.sample(mid)).toBe(b.sample(mid));
    expect(stateOf(a), `${name} frame ${k} sampled`).toEqual(stateOf(b));
  });
}

describe("LiveScene.push against the Map version", () => {
  it("server-like order: swap-removes and appends", () => {
    replay(serverLike(120, 300, 6, 0.02), "stable");
  });

  it("grows past the array capacity, then shrinks", () => {
    const steps = [5, 50, 500, 3000, 40, 2, 3000].map((n) => step(Array.from({ length: n }, (_, i) => i + 1)));
    replay(steps, "growth");
  });

  it("a fully shuffled order every frame", () => {
    const base = Array.from({ length: 400 }, (_, i) => 7 + 3 * i);
    replay(Array.from({ length: 40 }, () => step(shuffle([...base]))), "shuffled");
  });

  it("mass deaths and mass births", () => {
    const all = Array.from({ length: 500 }, (_, i) => i + 1);
    const half = all.filter((i) => i % 5 === 0);
    replay([step(all), step(half), step(all.slice(0, 3)), step(all.slice(0, 3).concat(shuffle(all.slice(100, 400)))), step([9999]), step(all)], "mass");
  });

  it("empty frames, a first frame, and ids that leave and come back", () => {
    const a = Array.from({ length: 50 }, (_, i) => i + 1);
    const b = a.slice(0, 20);
    replay([step([]), step(a), step([]), step([]), step(a), step(b), step(b), step(a), step(b), step(a.slice(10, 30)), step(a)], "empty and return");
  });

  it("slow gaps, hidden newborns and ghosts that expire", () => {
    const steps = serverLike(80, 100, 15, 0.1).map((s, k) => ({ ...s, dtMs: k % 7 === 0 ? 1 : k % 11 === 0 ? 1500 : s.dtMs, dtTicks: k % 5 === 0 ? 90 : s.dtTicks }));
    replay(steps, "timing");
  });

  it("duplicate ids inside a frame, in this frame and in the one before", () => {
    const a = [1, 2, 3, 4, 5, 6];
    replay([step(a), step([1, 1, 2, 2, 2, 3]), step([1, 2, 3, 3, 4]), step([4, 4, 4]), step([2, 1, 2, 1]), step([]), step([7, 7]), step(a), step(shuffle([1, 1, 1, 2, 9, 9, 3]))], "duplicates");
  });

  it("ids past 2^31 (i32 in the views, u32 on the wire) and ids that collide in a power-of-two table", () => {
    const ids = [0, 1, 2 ** 31, 2 ** 31 + 5, 2 ** 32 - 1, 2 ** 32 - 2, ...Array.from({ length: 200 }, (_, i) => i * 65536 + 3), ...Array.from({ length: 100 }, (_, i) => (i + 1) * 2 ** 24)];
    replay([step(ids), step(shuffle([...ids])), step(ids.slice(3)), step(ids)], "wide ids");
  });

  it("random mixtures of the above", () => {
    for (let r = 0; r < 20; r++) {
      const pool = Array.from({ length: 1 + ri(300) }, () => ri(2 ** 32));
      const steps: Step[] = [];
      for (let k = 0; k < 30; k++) {
        const take = pool.filter(() => rnd() < 0.8);
        steps.push({ ids: rnd() < 0.5 ? take : rnd() < 0.5 ? shuffle(take) : take.concat(take.slice(0, ri(5))), dtTicks: ri(40), dtMs: rnd() < 0.1 ? 0 : 50 + ri(400) });
      }
      replay(steps, `mix ${r}`);
    }
  });

  it("reset starts over", () => {
    const a = new LiveScene();
    const b = new RefScene();
    const f1 = frame(10, [1, 2, 3]);
    const f2 = frame(5, [2, 3, 4]);
    for (const sc of [a, b]) {
      sc.push(f1, 100);
      sc.reset();
      sc.push(f2, 200);
    }
    expect(stateOf(a)).toEqual(stateOf(b));
  });
});

describe("IdSlots", () => {
  it("answers like a Map filled in slot order with get-then-delete and iteration", () => {
    const t = new IdSlots();
    for (let r = 0; r < 200; r++) {
      const n = ri(60);
      const ids = Array.from({ length: n }, () => (rnd() < 0.3 ? ri(8) : ri(2 ** 32)));
      const m = new Map<number, number>();
      t.reset(n);
      ids.forEach((id, i) => {
        m.set(id, i);
        t.set(id, i);
      });
      for (let q = 0; q < 2 * n; q++) {
        const id = rnd() < 0.7 && n ? ids[ri(n)]! : ri(2 ** 32);
        const want = m.get(id) ?? -1;
        m.delete(id);
        expect(t.take(id)).toBe(want);
      }
      const got: [number, number][] = [];
      t.leftovers((id, i) => got.push([id, i]));
      expect(got).toEqual([...m]);
    }
  });
});
