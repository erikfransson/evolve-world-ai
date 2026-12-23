// @vitest-environment node
import { readFileSync, statSync } from "node:fs";
import { REMAKE, groundImageHashes, lookFiles } from "../../src/typescript/scripts/mapImageHash.ts";
import { GROUND_FILES, MAP_FILES } from "../../src/typescript/src/live/mapFiles.ts";
import { LIVE_MAP } from "../../src/typescript/src/live/mapTerrain.ts";
import { BACKDROP_SCALES } from "../../src/typescript/src/ui/groundBackdrop.ts";

const dir = new URL("../../src/typescript/src/live/maps/", import.meta.url);

describe("the shipped ground pictures of the Live map", () => {
  // A picture is valid when both hashes match: `map` (the built map by content, which also moves with any spec edit and, through mapAsset.test.ts, with any builder change that alters the map)
  // and `look` (the drawing code, not the builder or the specs). A builder edit that leaves the map unchanged needs no redraw.
  it("were drawn from the shipped map file and the current drawing code", () => {
    const made = JSON.parse(readFileSync(new URL("clock-ground.json", dir), "utf8")) as { map: string; look: string };
    const now = groundImageHashes("clock");
    expect(made.map, `the map file changed since the pictures were drawn: run ${REMAKE}`).toBe(now.map);
    expect(made.look, `the drawing code changed since the pictures were drawn: run ${REMAKE}`).toBe(now.look);
  });

  it("do not stamp the map builder or the specs, only the drawing code", () => {
    const files = lookFiles();
    for (const f of ["mapBuild", "fillUnreachable", "clock", "inlandSea"]) expect(files).not.toContain(`src/sim/maps/${f}.ts`);
    expect(files).toContain("src/ui/terrainScene.ts");
  });

  it("are there for every scale, with a preview small enough to inline", () => {
    expect(Object.keys(GROUND_FILES)).toEqual(Object.keys(MAP_FILES));
    expect(GROUND_FILES[LIVE_MAP]).toBeDefined();
    for (const s of BACKDROP_SCALES) expect(statSync(new URL(`clock-ground-${s}.webp`, dir)).size).toBeGreaterThan(1000);
    expect(statSync(new URL("clock-ground-preview.webp", dir)).size).toBeLessThan(4096);
    expect(readFileSync(new URL("../../src/typescript/src/live.css", import.meta.url), "utf8")).toContain("clock-ground-preview.webp"); // inlined there by the build (under 4 kB)
  });
});
