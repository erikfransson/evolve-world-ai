import { RADIUS } from "./room.ts";
import type { Member, Room } from "./room.ts";
import { HIT_CREATURE, HIT_FOOD, HIT_WALL } from "../../sim/types.ts";
import type { HitKind } from "../../sim/types.ts";
import { BrainPicture, brainLook } from "./brain.ts";
import type { BrainLook } from "./brain.ts";
import { FOUNDERS } from "./founders.ts";
import { paintCallout } from "./paint.ts";
import { Stage } from "./stage.ts";

const TRAIL_GAP = 24; // CSS px between two pieces of a trail
const MAX_PER_MOVE = 10; // pieces one pointer event may drop
const DRAG_FROM = 10; // CSS px a finger moves before it draws a trail
const PICK = 26; // CSS px around a creature that count as a click on it
const SAYS_EVERY = 14; // ticks between two changes of the readout

const SEES: Partial<Record<HitKind, string>> = { [HIT_FOOD]: "food", [HIT_CREATURE]: "a creature", [HIT_WALL]: "a wall" };

// What a creature's rays report, the most telling hit first: "food, left".
export function readout(m: Member): string {
  const { rays, rayOffsets } = m.creature;
  for (const kind of [HIT_FOOD, HIT_CREATURE, HIT_WALL] as const) {
    let best = -1;
    rays.forEach((r, i) => {
      if (r.kind === kind && (best < 0 || r.closeness > rays[best]!.closeness)) best = i;
    });
    if (best < 0) continue;
    const a = rayOffsets[best]!;
    return `${SEES[kind]}, ${a < -0.35 ? "left" : a > 0.35 ? "right" : "ahead"}`;
  }
  return "nothing near";
}

// The first screen: the room, the pointer that feeds it and the panel with one creature's brain.
export function heroStage(root: HTMLElement, signal: AbortSignal): Stage {
  const $ = <T extends HTMLElement>(sel: string): T => root.querySelector<T>(sel)!;
  const canvas = $<HTMLCanvasElement>(".world");
  const panel = $(".mind");
  const name = $(".mind-name");
  const sees = $(".mind-sees");
  const ate = $(".mind-ate");
  const own = $(".hero").querySelectorAll<HTMLElement>("[data-wall], [data-letter]");
  const bar = document.querySelectorAll<HTMLElement>(".home-top > *"); // they lie over the room, so they are walls too
  const walls = [...own, ...bar];
  const picture = new BrainPicture($<HTMLCanvasElement>(".mind canvas"));
  const swatch = $(".mind-dot");
  let colors: BrainLook | null = null;
  let followed: Member | null = null;
  let saidAt = -SAYS_EVERY;

  const alive = (room: Room): Member[] => room.members.filter((m) => m.fading < 0);

  function follow(m: Member | null): void {
    followed = m;
    saidAt = -SAYS_EVERY;
    if (!m) return;
    name.textContent = FOUNDERS[m.family]!.name;
    swatch.style.background = `var(--pg-c${m.family + 1})`;
  }

  function say(room: Room): void {
    if (!followed || room.tick - saidAt < SAYS_EVERY) return;
    saidAt = room.tick;
    const text = readout(followed);
    if (sees.textContent !== text) sees.textContent = text;
    const count = String(followed.eaten);
    if (ate.textContent !== count) ate.textContent = count;
  }

  // A wall gives way a little when a creature runs into it.
  function nudge(room: Room): void {
    for (const b of room.bumps) {
      const el = walls[b.owner];
      if (!el || b.owner >= own.length || stage.still || !el.animate) continue;
      const d = el.dataset.letter ? 7 : 3;
      el.animate([{ translate: "0 0" }, { translate: `${b.dx * d}px ${b.dy * d}px`, offset: 0.25 }, { translate: `${-b.dx * d * 0.25}px ${-b.dy * d * 0.25}px`, offset: 0.6 }, { translate: "0 0" }], { duration: 420, easing: "ease-out" });
    }
    room.bumps.length = 0;
  }

  const stage = new Stage(canvas, {
    scale: (w) => (w < 700 ? 1 : w < 1700 ? 1.25 : 1.5),
    room: (area) => {
      const population = Math.max(5, Math.min(12, Math.round(area / 115_000)));
      return { founders: FOUNDERS, population, maxPopulation: population + 6, food: 2 * population + 4, maxFood: 6 * population + 30, seed: 11 };
    },
    walls,
    rays: (m) => (m === followed ? 1 : 0.38),
    onTicks(room) {
      if (!followed || followed.fading >= 0 || !room.members.includes(followed)) follow(alive(room)[0] ?? null);
      say(room);
      nudge(room);
    },
    over(ctx, room, look, between, px) {
      if (!followed) return;
      paintCallout(ctx, followed, between, look, px, stage.boxOf(panel));
      if (room.members.includes(followed)) picture.draw(followed.creature, (colors ??= brainLook(panel)));
    },
  });

  // Feeding: a click or tap drops a few pieces, a drag draws a trail. A finger that moves up or down scrolls the page (touch-action: pan-y).
  let pointer = -1;
  let drawing = false;
  let [startX, startY, lastX, lastY] = [0, 0, 0, 0];
  const at = (e: PointerEvent): [number, number] => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  function drop(x: number, y: number): void {
    stage.room?.dropFood(x / stage.scale, y / stage.scale);
  }
  function tap(x: number, y: number): void {
    const { room, scale } = stage;
    if (!room) return;
    const hit = alive(room).find((m) => Math.hypot(m.creature.state.x * scale - x, m.creature.state.y * scale - y) < PICK);
    if (hit) follow(hit);
    else for (let i = 0; i < 3; i++) drop(x + 13 * Math.cos(2.1 * i - 1.2), y + 13 * Math.sin(2.1 * i - 1.2));
    settled();
  }
  // Without motion nothing redraws by itself, so what the creatures now see and think is shown at once.
  function settled(): void {
    const { room } = stage;
    if (!stage.still || !room) return;
    room.look();
    if (followed) saidAt = -SAYS_EVERY;
    say(room);
    stage.draw();
  }
  const done = (): void => {
    pointer = -1;
    drawing = false;
  };
  canvas.addEventListener("pointerdown", (e) => {
    if (pointer >= 0 || e.button !== 0) return;
    pointer = e.pointerId;
    [startX, startY] = [lastX, lastY] = at(e);
  }, { signal });
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerId !== pointer) return;
    const [x, y] = at(e);
    if (!drawing) {
      if (Math.hypot(x - startX, y - startY) < DRAG_FROM) return;
      drawing = true;
      canvas.setPointerCapture?.(e.pointerId);
      drop(startX, startY);
    }
    for (let i = 0; i < MAX_PER_MOVE; i++) {
      const d = Math.hypot(x - lastX, y - lastY);
      if (d < TRAIL_GAP) break;
      lastX += ((x - lastX) / d) * TRAIL_GAP;
      lastY += ((y - lastY) / d) * TRAIL_GAP;
      drop(lastX, lastY);
    }
    settled();
  }, { signal });
  canvas.addEventListener("pointerup", (e) => {
    if (e.pointerId !== pointer) return;
    if (!drawing) tap(startX, startY);
    done();
  }, { signal });
  canvas.addEventListener("pointercancel", done, { signal }); // the browser took the gesture for a scroll

  $(".mind-feed").addEventListener("click", () => {
    if (!followed) return;
    const s = followed.creature.state;
    for (let i = -1; i <= 1; i++) stage.room?.dropFood(s.x + 5.5 * RADIUS * Math.cos(s.heading + 0.3 * i), s.y + 5.5 * RADIUS * Math.sin(s.heading + 0.3 * i));
    settled();
  }, { signal });
  $(".mind-next").addEventListener("click", () => {
    const { room } = stage;
    if (!room) return;
    const list = alive(room);
    follow(list[(list.indexOf(followed!) + 1) % list.length] ?? null);
    say(room);
    settled();
  }, { signal });
  return stage;
}
