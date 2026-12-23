import { TickClock } from "../../ui/tickClock.ts";

// One moving canvas of a homepage design.
export interface Animated {
  canvas: HTMLCanvasElement;
  step(ticks: number): void; // move on by whole ticks, 0 on some frames
  draw(): void; // paint as it stands; called without step after a resize or with reduced motion
}

// Runs the canvases that are on screen, in one frame loop. The loop stands still while the tab is hidden, nothing is in view or the visitor asked for
// reduced motion (each canvas is then drawn once). Returns the stop: no frame, observer or listener is left after it.
export function animate(items: readonly Animated[], ticksPerSecond: number): () => void {
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const visible = new Set<Animated>();
  const clock = new TickClock(0);
  const listening = new AbortController();
  let raf = 0;

  function frame(now: number): void {
    raf = 0;
    const ticks = clock.advance(now, ticksPerSecond);
    for (const item of visible) {
      item.step(ticks);
      item.draw();
    }
    schedule(true);
  }

  // A restart drops the time spent stopped.
  function schedule(continuing = false): void {
    if (raf || reducedMotion.matches || document.hidden || visible.size === 0 || listening.signal.aborted) return;
    if (!continuing) clock.reset(performance.now());
    raf = requestAnimationFrame(frame);
  }

  const itemOf = (e: { target: Element }): Animated => items.find((i) => i.canvas === e.target)!;
  const inView = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const item = itemOf(e);
      if (e.isIntersecting) {
        visible.add(item);
        item.draw();
      } else visible.delete(item);
    }
    schedule();
  });
  const resized = new ResizeObserver((entries) => entries.forEach((e) => itemOf(e).draw()));
  for (const item of items) {
    inView.observe(item.canvas);
    resized.observe(item.canvas);
  }
  const { signal } = listening;
  document.addEventListener("visibilitychange", () => schedule(), { signal });
  reducedMotion.addEventListener("change", () => schedule(), { signal });

  return () => {
    listening.abort();
    cancelAnimationFrame(raf);
    inView.disconnect();
    resized.disconnect();
  };
}
