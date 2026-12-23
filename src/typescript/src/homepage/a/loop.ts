// One big canvas of the page.
export interface Layer {
  canvas: HTMLCanvasElement;
  maxDpr: number;
  fixed?: boolean; // a drawing that never moves: it is painted when it comes into view and on a redraw, and never holds up a moving one
  draw(ctx: CanvasRenderingContext2D, w: number, h: number, dt: number): void; // w and h in CSS pixels; dt in seconds since its last picture, 0 for a redraw
}

const MAX_DT = 0.1;

// Runs the moving canvas that takes up most of the window, and only that one; the others in view hold their last picture. Everything stands still in a hidden
// tab, off screen and with reduced motion. add takes more canvases later. redraw paints every canvas once, for example when a picture has
// loaded. That includes those not reached yet, so scrolling never meets an empty one.
// stop leaves nothing running. after is called behind every picture, with the time in ms.
export function runLayers(first: readonly Layer[], after: (now: number) => void): { add(more: readonly Layer[]): void; redraw(): void; stop(): void } {
  const layers: Layer[] = [];
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const inView = new Set<Layer>(); // the moving ones
  const listening = new AbortController();
  const { signal } = listening;
  let raf = 0;
  let last = 0;

  function paint(layer: Layer, dt: number): void {
    const { canvas } = layer;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx || !(w > 0 && h > 0)) return;
    const dpr = Math.min(layer.maxDpr, devicePixelRatio || 1);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) [canvas.width, canvas.height] = [pw, ph];
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    layer.draw(ctx, w, h, dt);
  }

  const shown = (l: Layer): number => {
    const r = l.canvas.getBoundingClientRect();
    return Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
  };
  const front = (): Layer | undefined => (inView.size < 2 ? [...inView][0] : [...inView].reduce((a, b) => (shown(b) > shown(a) ? b : a)));

  function frame(now: number): void {
    raf = 0;
    const dt = Math.min(MAX_DT, Math.max(0, (now - last) / 1000));
    last = now;
    const layer = front();
    if (layer) paint(layer, dt);
    after(now);
    if (!reducedMotion.matches && !document.hidden && inView.size > 0) raf = requestAnimationFrame(frame);
  }
  function start(): void {
    if (raf || reducedMotion.matches || document.hidden || inView.size === 0 || signal.aborted) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  }
  const redraw = (): void => {
    if (signal.aborted) return;
    layers.forEach((l) => paint(l, 0));
    after(performance.now());
  };

  const layerOf = (e: { target: Element }): Layer => layers.find((l) => l.canvas === e.target)!;
  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const layer = layerOf(e);
      if (e.isIntersecting) {
        if (!layer.fixed) inView.add(layer);
        paint(layer, 0);
      } else inView.delete(layer);
    }
    start();
  });
  const resized = new ResizeObserver((entries) => entries.forEach((e) => paint(layerOf(e), 0)));
  function add(more: readonly Layer[]): void {
    if (signal.aborted) return;
    layers.push(...more);
    for (const l of more) {
      seen.observe(l.canvas);
      resized.observe(l.canvas);
    }
  }
  add(first);
  document.addEventListener("visibilitychange", start, { signal });
  reducedMotion.addEventListener("change", start, { signal });

  return {
    add,
    redraw,
    stop() {
      listening.abort();
      cancelAnimationFrame(raf);
      seen.disconnect();
      resized.disconnect();
    },
  };
}
