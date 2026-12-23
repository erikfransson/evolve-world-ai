import type { Animated } from "../shared/animate.ts";
import { FOUNDERS, untrained } from "./founders.ts";
import type { Founder } from "./room.ts";
import { LiveTile } from "./liveTile.ts";
import { Stage } from "./stage.ts";

const ROUND = 1300; // ticks of one before-and-after round, about half a minute


const cornerOf = (el: Element): number => parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;

// The scenes of the four tiles. Each is the real engine in its own setting, except the Live map, which is the shared map scene.
export function tileStages(root: HTMLElement): { tiles: Animated[]; stages: Stage[] } {
  const canvas = (name: string): HTMLCanvasElement => root.querySelector<HTMLCanvasElement>(`canvas[data-tile="${name}"]`)!;
  const wallsIn = (c: HTMLElement): HTMLElement[] => [...c.parentElement!.querySelectorAll<HTMLElement>("[data-wall]")];

  // Ecosystem: families share one world and have children.
  const eco = canvas("ecosystem");
  const ecosystem = new Stage(eco, {
    scale: (w) => (w < 500 ? 0.7 : 0.85),
    room: (area) => {
      const population = Math.max(8, Math.min(14, Math.round(area / 26_000)));
      return { founders: FOUNDERS, population, maxPopulation: population + 8, food: 34, maxFood: 40, seed: 5 };
    },
    walls: wallsIn(eco),
    get corner() { return cornerOf(eco.parentElement!); },
    rays: () => 0,
  });

  // Trials: one creature, alone.
  const alone = canvas("trials");
  const trials = new Stage(alone, {
    scale: (w) => w / 440,
    room: () => ({ founders: [FOUNDERS[1]!], population: 1, maxPopulation: 1, food: 9, maxFood: 9, seed: 3 }),
    walls: wallsIn(alone),
    get corner() { return cornerOf(alone.parentElement!); },
    rays: () => 0.9,
  });

  // RL Arena: the same body in the same room with the same food, once with a random brain and once with the trained one.
  const learner = FOUNDERS[0]!;
  let round = 0;
  const pair = (name: string, founder: () => Founder, family: string): Stage => {
    const c = canvas(name);
    const score = c.parentElement!.querySelector<HTMLElement>(".score")!;
    const stage: Stage = new Stage(c, {
      scale: (w) => w / 330,
      room: () => ({ founders: [founder()], population: 1, maxPopulation: 1, food: 12, maxFood: 12, seed: 40 + round }),
      walls: [],
      rays: () => 0.9,
      onTicks(room) {
        const text = String(room.members[0]?.eaten ?? 0);
        if (score.textContent !== text) score.textContent = text;
        if (room.tick < ROUND || name !== "after") return;
        round++;
        before.restart();
        after.restart();
      },
    });
    c.style.setProperty("--pg-c1", `var(--pg-${family})`);
    return stage;
  };
  const before = pair("before", () => untrained(learner, 100 + round), "before");
  const after = pair("after", () => learner, "after");
  const stages = [ecosystem, trials, before, after];
  return { stages, tiles: [new LiveTile(canvas("live")), ...stages] };
}
