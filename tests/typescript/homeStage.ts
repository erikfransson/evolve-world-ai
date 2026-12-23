import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const foundersFile: unknown = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../src/typescript/public/live-founders.json"), "utf8"));

export interface HomeStage {
  play(frames: number): void; // runs what waits for a frame, 50 ms apart
  drawn(canvas?: HTMLCanvasElement): number; // calls to the canvas' context, or to all of them
  running(): [frames: number, observers: number]; // what a design has left waiting
}

// What a homepage design meets in a browser, for one test in happy-dom: canvases with a size, all in view at once (or none yet), frames run by hand, and a
// site that serves the founders file and nothing else.
export function homeStage({ inView = true } = {}): HomeStage {
  const observers = new Set<object>();
  const frames = new Map<number, FrameRequestCallback>();
  const contexts = new Map<HTMLCanvasElement, { calls: number; ctx: object }>();
  let nextFrame = 0;
  let now = performance.now();

  function contextOf(canvas: HTMLCanvasElement): object {
    const made = contexts.get(canvas);
    if (made) return made.ctx;
    const entry = { calls: 0, ctx: {} };
    const call = (name: string | symbol) => (...a: number[]): object => {
      entry.calls++;
      return name === "getImageData" ? { width: a[2], height: a[3], data: new Uint8ClampedArray(4 * a[2]! * a[3]!) } : { addColorStop() {}, width: 0 };
    };
    entry.ctx = new Proxy({}, { get: (_, k) => (k === "canvas" ? canvas : call(k)), set: () => true });
    contexts.set(canvas, entry);
    return entry.ctx;
  }

  vi.stubGlobal("fetch", (url: URL | string) => (String(url).endsWith("live-founders.json") ? Promise.resolve({ ok: true, json: () => Promise.resolve(foundersFile) }) : Promise.reject(new Error("no network"))));
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => (frames.set(++nextFrame, fn), nextFrame));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal("ResizeObserver", class { observe() { observers.add(this); } unobserve() {} disconnect() { observers.delete(this); } });
  vi.stubGlobal("IntersectionObserver", class {
    cb: (e: object[]) => void;
    constructor(cb: (e: object[]) => void) { this.cb = cb; }
    observe(target: Element) { observers.add(this); if (inView) this.cb([{ target, isIntersecting: true }]); }
    unobserve() {}
    disconnect() { observers.delete(this); }
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) { return contextOf(this) as never; });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  return {
    play(count) {
      for (let i = 0; i < count; i++) {
        const run = [...frames.values()];
        frames.clear();
        now += 50;
        run.forEach((fn) => fn(now));
      }
    },
    drawn: (canvas) => (canvas ? contexts.get(canvas)?.calls ?? 0 : [...contexts.values()].reduce((n, c) => n + c.calls, 0)),
    running: () => [frames.size, observers.size],
  };
}
