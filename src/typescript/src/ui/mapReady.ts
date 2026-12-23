import type { DrawableMapParts } from "../sim/maps/mapParts.ts";
import { mapTerrain, seedMapTerrain } from "../sim/terrain.ts";
import { useRockGeometry } from "./rockOutline.ts";
import type { RockGeometry } from "./rockOutline.ts";

// A named map built elsewhere (the page's map worker), as the arrays a thread needs to draw and run it without the map builder.
export interface MapReady {
  name: string;
  width: number;
  height: number;
  parts: DrawableMapParts; // with its paint grid (null for a map without a wash): it is what the drawing side computes the wash from
  outlines: RockGeometry | null; // none when the map came from the simulation worker, which does not trace rock: the drawing side traces it
}

// Makes terrainOf return this map in this thread without building it.
export function applyMap(m: MapReady): void {
  if (m.parts.paint === undefined) throw new Error(`map "${m.name}" was sent for drawing without its paint grid`); // never draw a painted map with a plain wash
  seedMapTerrain(m.name, m.width, m.height, m.parts);
  if (m.outlines) useRockGeometry(mapTerrain(m.name, m.width, m.height), m.outlines);
}
