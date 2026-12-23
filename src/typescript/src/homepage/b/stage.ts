import { fitCanvas } from "../../ui/canvas.ts";
import { WARMUP_TICKS, arenaScene, ecosystemScene, liveMapScene, trialsScene } from "../../ui/landing/index.ts";
import type { Scene } from "../../ui/landing/index.ts";
import liveMap from "../../ui/landing/live-map.webp";
import { animate } from "../shared/animate.ts";
import type { Animated } from "../shared/animate.ts";
import type { PageId } from "../shared/content.ts";

// One figure of the guide. Only one figure moves at a time: the one pointed at or focused, else the one closest to the middle of the screen.
export interface Figure {
  canvas: HTMLCanvasElement;
  awake: boolean;
  readonly still: boolean; // nothing left to move, so it is not drawn again
  step(ticks: number): void;
  draw(): void;
}

export const TICKS = 90; // drawing ticks per second
const SCENE_TICKS = 2; // per tick of a scene: they run at 1.5 times real time

export function stage(root: HTMLElement, figures: readonly Figure[]): () => void {
  const listening = new AbortController();
  const { signal } = listening;
  let moved = true; // the page was scrolled or resized since the last choice
  let held: Figure | undefined; // pointed at or focused
  const figureAt = (target: EventTarget | null): Figure | undefined => {
    const host = target instanceof Element ? target.closest("figure, article") : null;
    return host ? figures.find((f) => host.contains(f.canvas)) : undefined;
  };

  function choose(): void {
    moved = false;
    let best = held;
    let bestD = Infinity;
    if (!held) for (const f of figures) {
      const b = f.canvas.getBoundingClientRect();
      if (b.bottom <= 0 || b.top >= innerHeight || b.right <= 0 || b.left >= innerWidth) continue;
      const d = Math.hypot((b.left + b.right - innerWidth) / 2, (b.top + b.bottom - innerHeight) / 2);
      if (d < bestD) {
        bestD = d;
        best = f;
      }
    }
    for (const f of figures) f.awake = f === best;
  }

  const items = figures.map((f): Animated => {
    let resting = false; // the coming draw belongs to a frame in which this figure does not move
    return {
      canvas: f.canvas,
      step(ticks) {
        if (moved) choose();
        resting = f.still;
        if (!resting) f.step(ticks);
      },
      draw() {
        if (!resting) f.draw();
        resting = false;
      },
    };
  });

  const hold = (f: Figure | undefined): void => {
    held = f;
    moved = true;
  };
  root.addEventListener("pointerover", (e) => e.pointerType === "mouse" && hold(figureAt(e.target)), { signal });
  root.addEventListener("pointerleave", () => hold(undefined), { signal });
  root.addEventListener("focusin", (e) => (e.target as Element).matches(":focus-visible") && hold(figureAt(e.target)), { signal });
  root.addEventListener("focusout", () => hold(undefined), { signal });
  addEventListener("scroll", () => (moved = true), { signal, passive: true, capture: true }); // capture: the row of plates scrolls too
  addEventListener("resize", () => (moved = true), { signal });
  const stop = animate(items, TICKS);
  return () => {
    listening.abort();
    stop();
  };
}

const SCENES: Record<PageId, (seed: number) => Scene> = { live: liveMapScene, ecosystem: ecosystemScene, trials: trialsScene, arena: arenaScene };

// One of the small worlds of the other pages as a figure. It is built when it is first drawn.
export function sceneFigure(canvas: HTMLCanvasElement, id: PageId): Figure {
  const ctx = canvas.getContext("2d")!;
  let scene: Scene | null = null;
  let due = 0;
  const figure: Figure = {
    canvas,
    awake: false,
    get still() {
      return !this.awake;
    },
    step(ticks) {
      for (due += ticks; due >= SCENE_TICKS; due -= SCENE_TICKS) scene?.step();
    },
    draw() {
      if (!canvas.isConnected) return; // the map picture may arrive after the design is gone
      fitCanvas(canvas);
      (scene ??= build()).draw(ctx);
    },
  };
  function build(): Scene {
    const s = SCENES[id](7);
    for (let i = 0; i < WARMUP_TICKS; i++) s.step(); // start mid-action
    if (id === "live") {
      const img = new Image();
      img.src = liveMap;
      img.decode().then(() => {
        (s as ReturnType<typeof liveMapScene>).background = img;
        figure.draw();
      }, () => {});
    }
    return s;
  }
  return figure;
}
