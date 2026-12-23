import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { MAX_ASSET_BYTES, decodeMapAsset } from "../../src/typescript/src/live/mapFormat.ts";
import { mapSpec, seedBuiltMap } from "../../src/typescript/src/sim/maps/index.ts";

// The map a start needs, read from the file the page ships (src/live/maps/<name>.bin) instead of built, which takes seconds. The file is part of the checkout, like the code:
// never a path or bytes from a visitor or the state directory. It is used only when its header names this map, this size and this server's mapVersion (the hash of the map's design
// plus MAP_BUILD), the gzip checksum holds and every array fits (decodeMapAsset, unpackMap). Otherwise the server builds the map as before. mapAsset.test.ts keeps the file equal to a fresh build.

const MAX_FILE_BYTES = 8 << 20; // gzipped; the Six Realms file is about 0.9 MB
const shippedFile = (name: string): string => fileURLToPath(new URL(`../../src/typescript/src/live/maps/${name}.bin`, import.meta.url));

// Takes the shipped file as this thread's built map of that name. Returns null when it did, else why not (then the first use builds the map).
export function seedShippedMap(name: string, file = shippedFile(name)): string | null {
  const spec = mapSpec(name);
  if (!spec) return `no map "${name}"`;
  try {
    const { size } = statSync(file);
    if (size > MAX_FILE_BYTES) return `the file has ${size} bytes, more than ${MAX_FILE_BYTES}`;
    const asset = decodeMapAsset(gunzipSync(readFileSync(file), { maxOutputLength: MAX_ASSET_BYTES }), spec.name, spec.width, spec.height);
    if (!asset?.parts.ok) return "the file is not this version of the map";
    seedBuiltMap(spec.name, { parts: asset.parts, stats: undefined });
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
