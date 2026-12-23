import type { Founder } from "../../live/founders.ts";
import { Life } from "../shared/plate/life.ts";
import { Plate } from "../shared/plate/plate.ts";
import type { Setting } from "../shared/plate/plate.ts";
import { realmOf } from "../shared/plate/realms.ts";
import type { Layer } from "./loop.ts";

// The six families the Live World starts with, each as its body, its rays and its brain below them like roots (shared/plate). One is large and lives in a
// small world of its own, the others are still drawings to choose from. Until the visitor chooses, the next one takes over every few seconds.
const TICKS = 90; // drawing ticks per second
const SHOW = 16; // seconds
const FIRST = "oracle"; // the biggest brain

const large = (w: number, h: number): Setting => {
  const reach = Math.min(w * 0.49, h * 0.47);
  return { x: w / 2, y: Math.round(reach + 6), scale: reach / 170, rootsW: Math.min(w * 0.94, 2.1 * reach), rootsH: h - reach - 8, line: [0, w] };
};
const small = (w: number, h: number): Setting => {
  const reach = Math.min(w * 0.47, h * 0.46);
  return { x: w / 2, y: Math.round(reach + 4), scale: reach / 170, rootsW: w * 0.84, rootsH: h - reach - 4, line: [0, w] };
};

const text = (f: Founder): string => {
  const { plan } = f;
  return `${plan.rayCount} rays, ${plan.hiddenLayers.reduce((a, b) => a + b, 0)} neurons, ${f.genome.length.toLocaleString("en")} weights`;
};

// Fills the section and returns its canvases' layers for the page's loop.
export function brainLayers(section: HTMLElement, founders: readonly Founder[], still: () => boolean, signal: AbortSignal, redraw: () => void): Layer[] {
  const canvas = section.querySelector<HTMLCanvasElement>(".star")!;
  const picks = section.querySelector<HTMLElement>(".picks")!;
  const others = (f: Founder): Founder[] => founders.filter((o) => o !== f);
  let at = Math.max(0, founders.findIndex((f) => f.id === FIRST));
  let plate!: Plate;
  let shown = 0; // seconds
  let due = 0; // ticks
  let chosen = false;

  function show(i: number): void {
    at = i;
    shown = due = 0;
    const f = founders[i]!;
    plate = new Plate(canvas, new Life(f, others(f), 11 + i), large, { labels: true, grow: !still() });
    plate.awake = true;
    if (still()) plate.preview(400);
    section.style.setProperty("--spot-h", String(realmOf(f.id)?.ink ?? 145));
    section.querySelector(".name")!.textContent = f.name;
    section.querySelector(".facts")!.textContent = text(f);
    section.querySelector(".home")!.textContent = realmOf(f.id)?.title ?? "";
    buttons.forEach((b, k) => b.setAttribute("aria-pressed", String(k === i)));
  }

  const thumbs: Layer[] = [];
  const buttons = founders.map((f, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.style.setProperty("--spot-h", String(realmOf(f.id)?.ink ?? 145));
    const picture = document.createElement("canvas");
    picture.setAttribute("aria-hidden", "true");
    const name = document.createElement("b");
    name.textContent = f.name;
    b.append(picture, name);
    b.addEventListener("click", () => {
      chosen = true;
      show(i);
      redraw();
    }, { signal });
    const drawing = new Plate(picture, new Life(f, [], 21 + i), small);
    thumbs.push({ canvas: picture, maxDpr: 2, fixed: true, draw: (_ctx, w) => drawing.draw(picture.width / w) });
    return b;
  });
  picks.replaceChildren(...buttons);
  show(at);
  section.hidden = false;

  return [{
    canvas,
    maxDpr: 2,
    draw(_ctx, w, _h, dt) {
      shown += dt;
      if (!chosen && shown > SHOW) show((at + 1) % founders.length);
      due += dt * TICKS;
      const ticks = Math.floor(due);
      due -= ticks;
      plate.step(ticks);
      plate.draw(canvas.width / w);
    },
  }, ...thumbs];
}
