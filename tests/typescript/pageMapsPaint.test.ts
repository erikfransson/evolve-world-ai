// @vitest-environment node
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import "../../src/typescript/src/sim/maps/index.ts";
import { decodeMapAsset } from "../../src/typescript/src/live/mapFormat.ts";
import { MAPS } from "../../src/typescript/src/sim/maps/index.ts";
import { unpackMap } from "../../src/typescript/src/sim/maps/mapParts.ts";
import type { MapParts } from "../../src/typescript/src/sim/maps/mapParts.ts";
import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import { drawingPartsOf, mapPartsOf, mapTerrain, Terrain } from "../../src/typescript/src/sim/terrain.ts";
import { applyMap } from "../../src/typescript/src/ui/mapReady.ts";
import { PageMaps } from "../../src/typescript/src/ui/pageMaps.ts";
import { rockGeometry, useRockGeometry } from "../../src/typescript/src/ui/rockOutline.ts";
import { tintPixels } from "../../src/typescript/src/ui/mapTint.ts";

// Six Realms has a colour wash. Every way its arrays reach a thread that draws must carry the wash: the tint computed from the unpacked arrays must equal the tint the page ships
// (clock.bin, which mapAsset.test.ts keeps equal to a fresh build). A map unpacked without its paint draws a plain wash (a different tint in nearly every byte).
const spec = MAPS.clock!;
const shipped = decodeMapAsset(new Uint8Array(gunzipSync(readFileSync(new URL("../../src/typescript/src/live/maps/clock.bin", import.meta.url)))), "clock", spec.width, spec.height)!;
const tintOf = (parts: MapParts): Uint8ClampedArray => {
  const m = unpackMap(spec.width, spec.height, parts);
  return tintPixels(new Terrain(m.rock, m.ground, spec.width, spec.height, m.weights));
};
const sameAsShipped = (parts: MapParts): boolean => Buffer.from(tintOf(parts)).equals(Buffer.from(shipped.tint));
const config = { ...DEFAULT_ECO_CONFIG, world: { ...DEFAULT_ECO_CONFIG.world, map: "clock", width: spec.width, height: spec.height } };

describe("the colour wash of a map handed to a thread that draws", () => {
  it("reaches the Ecosystem page's render side through PageMaps.load", { timeout: 300_000 }, async () => {
    const built = mapTerrain("clock", spec.width, spec.height);
    useRockGeometry(built, rockGeometry(built)); // the map worker's Terrain carries its outlines
    const maps = new PageMaps(async () => built);
    const ready = (await maps.load("clock", spec.width, spec.height))!;
    expect(sameAsShipped(ready.parts)).toBe(true);
  });

  it("reaches it through the simulation worker's map message, which builds the wash in that worker", { timeout: 300_000 }, () => {
    expect(sameAsShipped(drawingPartsOf(config)!)).toBe(true);
  });

  it("reaches the Live page through the map worker's reply", { timeout: 300_000 }, async () => {
    const replies: MapParts[] = [];
    const scope = {
      onmessage: null as null | ((e: { data: unknown }) => void),
      postMessage: (m: never, transfer: Transferable[]) => void replies.push(structuredClone(m, { transfer })),
    };
    vi.stubGlobal("self", scope);
    await import("../../src/typescript/src/worker/mapWorker.ts");
    scope.onmessage!({ data: { name: "clock" } });
    vi.unstubAllGlobals();
    expect(sameAsShipped(replies[0]!)).toBe(true);
  });

  it("is left out of the arrays for a thread that only simulates, and applyMap refuses drawing arrays without it", () => {
    expect(mapPartsOf(config)!.paint).toBeUndefined();
    const parts = mapPartsOf(config)!;
    expect(() => applyMap({ name: "clock", width: spec.width, height: spec.height, parts: parts as never, outlines: null })).toThrow(/without its paint grid/);
  });
});
