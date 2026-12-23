import { Meadow, realmLayer, sightLayer } from "./closer.ts";
import type { RealmLayer } from "./closer.ts";
import type { Ground } from "./ground.ts";
import { loadLife } from "./life.ts";
import type { Life } from "./life.ts";
import type { Layer } from "./loop.ts";
import { mindLayer } from "./mind.ts";

// Everything below the first screen, in one script that is loaded after it: the engine, the small world and its three views.
export interface Below {
  realm: RealmLayer;
  layers: Layer[];
  life(): Life | null; // null until the creatures are loaded
}

export function buildBelow(canvases: Record<"realm" | "sight" | "mind", HTMLCanvasElement>, ground: Ground, large: boolean, ready: () => void): Below {
  let life: Life | null = null;
  const get = (): Life | null => life;
  const meadow = new Meadow(ground, large ? 1.25 : 0.8);
  const realm = realmLayer(canvases.realm, meadow, get);
  loadLife().then((l) => {
    life = l;
    ready();
  }).catch((error) => console.warn("Homepage creatures:", error)); // the sections then keep their first pictures, without creatures
  return { realm, layers: [realm, sightLayer(canvases.sight, meadow, get), mindLayer(canvases.mind, get)], life: get };
}
