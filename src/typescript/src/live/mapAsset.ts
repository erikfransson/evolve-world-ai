import { mapSpec, mapVersion } from "../sim/maps/index.ts";
import { packMap } from "../sim/maps/mapParts.ts";
import { mapTerrain } from "../sim/terrain.ts";
import type { Terrain } from "../sim/terrain.ts";
import { tintPixels, seedTint } from "../ui/mapTint.ts";
import { floorPixels, seedFloorImage } from "../ui/noiseTex.ts";
import { rockGeometry } from "../ui/rockOutline.ts";
import { MAGIC, SECTIONS, decodeMapAsset, pad8 } from "./mapFormat.ts";
import type { Header, Key, MapAsset } from "./mapFormat.ts";
import { loadMapTerrain, terrainFromParts } from "./mapTerrain.ts";

// A hand-designed map prebuilt for the Live page: the arrays the map worker would make (rock, ground, weights, rock outlines) plus the
// floor and wash pixels, made by the same code ahead of time (scripts/buildMapAsset.ts) and shipped gzipped as a static file, so a first
// visit draws the map at once instead of building it for seconds. mapAsset.test.ts checks the shipped file still equals a fresh build.
// The page checks everything in it as it checks the worker's arrays, and builds the map on the worker when the file is missing or does not fit.

// The unzipped file of a map: magic, header length (u32), header JSON, then each section on an 8-byte boundary, the winter grid last if any.
export function encodeMapAsset(name: string): Uint8Array {
  const spec = mapSpec(name);
  if (!spec) throw new Error(`unknown map "${name}"`);
  const t = mapTerrain(spec.name, spec.width, spec.height);
  const parts = packMap(t)!;
  const g = rockGeometry(t);
  const data: Record<Key, ArrayBufferView> = { ...parts, ...g, floor: floorPixels(spec.width, spec.height), tint: tintPixels(t) };
  const winter = parts.winter;
  const header: Header = { name, version: mapVersion(name), width: spec.width, height: spec.height, sizes: SECTIONS.map((k) => data[k].byteLength), ...(winter ? { winterFood: winter.length } : {}) };
  const head = new TextEncoder().encode(JSON.stringify(header));
  let at = pad8(MAGIC.length + 4 + head.length);
  const out = new Uint8Array(at + header.sizes.reduce((s, n) => s + pad8(n), 0) + (winter ? pad8(winter.length) : 0));
  out.set(new TextEncoder().encode(MAGIC), 0);
  new DataView(out.buffer).setUint32(MAGIC.length, head.length, true);
  out.set(head, MAGIC.length + 4);
  for (const k of SECTIONS) {
    const v = data[k];
    out.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), at);
    at += pad8(v.byteLength);
  }
  if (winter) out.set(winter, at);
  return out;
}

// The Terrain of a map from a decoded file, its floor and wash seeded for drawing; null when anything does not fit.
export function terrainFromAsset(name: string, width: number, height: number, a: MapAsset): Terrain | null {
  const t = terrainFromParts(name, width, height, a.parts);
  if (!t || !seedFloorImage(width, height, a.floor) || !seedTint(t, a.tint)) return null;
  return t;
}

// Gunzips a fetched file (a server may already have taken the gzip off in transit).
async function gunzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Fetches and puts together the prebuilt map at url; null when it cannot (then the caller builds the map on a worker).
export async function loadMapAsset(url: string, name: string, width: number, height: number, timeoutMs = 20_000): Promise<Terrain | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const a = decodeMapAsset(await gunzip(new Uint8Array(await res.arrayBuffer())), name, width, height);
    return a ? terrainFromAsset(name, width, height, a) : null;
  } catch {
    return null;
  }
}

// The page's map loader: the prebuilt file when there is one for the map (files: name -> url), else (or when it fails) the worker build.
export function mapLoader(files: Readonly<Record<string, string>>): (name: string, width: number, height: number) => Promise<Terrain | null> {
  return async (name, width, height) => {
    const url = Object.hasOwn(files, name) ? files[name] : undefined;
    return (url ? await loadMapAsset(url, name, width, height) : null) ?? loadMapTerrain(name, width, height);
  };
}
