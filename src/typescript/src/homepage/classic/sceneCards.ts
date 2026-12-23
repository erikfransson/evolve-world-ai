import { fitCanvas } from "../../ui/canvas.ts";
import { TICK_SECONDS, WARMUP_TICKS, arenaScene, ecosystemScene, liveMapScene, trialsScene } from "../../ui/landing/index.ts";
import type { Scene } from "../../ui/landing/index.ts";
import liveMap from "../../ui/landing/live-map.webp";
import { animate } from "../shared/animate.ts";
import type { Animated } from "../shared/animate.ts";
import type { PageId } from "../shared/content.ts";

const SPEED = 1.5; // times real time

// The Live scene draws plain ground until its map picture has loaded.
function liveScene(seed: number, redraw: () => void): Scene {
  const scene = liveMapScene(seed);
  const img = new Image();
  img.src = liveMap;
  img.decode().then(
    () => {
      scene.background = img;
      redraw();
    },
    () => {},
  );
  return scene;
}

const SCENES: Record<PageId, (seed: number, redraw: () => void) => Scene> = { trials: trialsScene, ecosystem: ecosystemScene, arena: arenaScene, live: liveScene };

// Plays the small looping worlds in every <canvas data-scene="live | ecosystem | trials | arena"> under root. The scenes are 360 x 225 units, best shown at 8:5.
// Returns the stop.
export function playSceneCards(root: ParentNode): () => void {
  const items = [...root.querySelectorAll<HTMLCanvasElement>("canvas[data-scene]")].map((canvas): Animated => {
    const ctx = canvas.getContext("2d")!;
    const draw = (): void => {
      if (!canvas.isConnected) return; // the map picture may arrive after the design is gone
      fitCanvas(canvas);
      scene.draw(ctx);
    };
    const scene = SCENES[canvas.dataset.scene as PageId](7, draw);
    for (let i = 0; i < WARMUP_TICKS; i++) scene.step(); // start mid-action
    return {
      canvas,
      draw,
      step(ticks) {
        for (let i = 0; i < ticks; i++) scene.step();
      },
    };
  });
  return animate(items, SPEED / TICK_SECONDS);
}
