import { mapSpec, mapVersion } from "../sim/maps/index.ts";
import { hasWinterGround } from "../sim/maps/mapBuild.ts";
import type { MapOut } from "../worker/mapWorker.ts";

// The layout of a prebuilt map file and its reader. Apart from mapAsset.ts, which writes the file and draws from it, so the live server can read the map (server/src/shippedMap.ts) without loading the drawing code.

export const MAGIC = "EWMAP1";
export const SECTIONS = ["rock", "ground", "food", "poison", "bodyLoops", "loopPoints", "points", "floor", "tint"] as const;
export type Key = (typeof SECTIONS)[number];
const TYPES: Record<Key, Float64ArrayConstructor | Uint32ArrayConstructor | Uint8ArrayConstructor | Uint8ClampedArrayConstructor> = {
  rock: Float64Array,
  ground: Uint8Array,
  food: Uint8Array,
  poison: Uint8Array,
  bodyLoops: Uint32Array,
  loopPoints: Uint32Array,
  points: Float64Array,
  floor: Uint8ClampedArray,
  tint: Uint8ClampedArray,
};
export const MAX_ASSET_BYTES = 32 << 20; // unzipped; the Inland Sea's is about 3 MB
export const pad8 = (n: number): number => (n + 7) & ~7;

export interface Header {
  name: string;
  version: string;
  width: number;
  height: number;
  sizes: number[]; // bytes per section, in SECTIONS order
  winterFood?: number; // bytes of the winter ground section after them, only for a map with winter ground (the others encode as before)
}

export interface MapAsset {
  parts: MapOut;
  floor: Uint8ClampedArray<ArrayBuffer>;
  tint: Uint8ClampedArray<ArrayBuffer>;
}

// The sections of an unzipped file of this map, version and size; null when it is not one. Only the layout is checked here: the arrays
// go through the same checks as the worker's (terrainFromParts) and the pixels must fit their images (seedFloorImage, seedTint).
export function decodeMapAsset(bytes: Uint8Array, name: string, width: number, height: number): MapAsset | null {
  try {
    if (bytes.length > MAX_ASSET_BYTES || bytes.length < MAGIC.length + 4 || new TextDecoder().decode(bytes.subarray(0, MAGIC.length)) !== MAGIC) return null;
    const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(MAGIC.length, true);
    if (MAGIC.length + 4 + n > bytes.length) return null;
    const h = JSON.parse(new TextDecoder().decode(bytes.subarray(MAGIC.length + 4, MAGIC.length + 4 + n))) as Partial<Header>;
    if (h.name !== name || h.version !== mapVersion(name) || h.width !== width || h.height !== height) return null;
    const sizes = h.sizes;
    if (!Array.isArray(sizes) || sizes.length !== SECTIONS.length) return null;
    let at = pad8(MAGIC.length + 4 + n);
    const out = {} as Record<Key, ArrayBufferView>;
    for (let i = 0; i < SECTIONS.length; i++) {
      const k = SECTIONS[i]!;
      const size = sizes[i];
      const T = TYPES[k];
      if (!Number.isInteger(size) || size! < 0 || size! % T.BYTES_PER_ELEMENT !== 0 || at + size! > bytes.length) return null;
      const copy = new Uint8Array(size!); // a copy: aligned, and its own buffer (a Node Buffer's slice would be a view)
      copy.set(bytes.subarray(at, at + size!));
      out[k] = new T(copy.buffer);
      at += pad8(size!);
    }
    // The winter grid: there exactly when the map has winter ground, one byte per weight node.
    const spec = mapSpec(name);
    if ((h.winterFood !== undefined) !== (spec ? hasWinterGround(spec) : false)) return null;
    let winter: Uint8Array | undefined;
    if (h.winterFood !== undefined) {
      const size = h.winterFood;
      if (!Number.isInteger(size) || size !== sizes[SECTIONS.indexOf("food")] || at + size > bytes.length) return null;
      winter = new Uint8Array(size);
      winter.set(bytes.subarray(at, at + size));
    }
    const o = out as unknown as { rock: Float64Array; ground: Uint8Array; food: Uint8Array; poison: Uint8Array; bodyLoops: Uint32Array; loopPoints: Uint32Array; points: Float64Array; floor: Uint8ClampedArray<ArrayBuffer>; tint: Uint8ClampedArray<ArrayBuffer> };
    return {
      parts: { ok: true, ms: 0, rock: o.rock, ground: o.ground, food: o.food, poison: o.poison, ...(winter ? { winter } : {}), outlines: { bodyLoops: o.bodyLoops, loopPoints: o.loopPoints, points: o.points } },
      floor: o.floor,
      tint: o.tint,
    };
  } catch {
    return null;
  }
}
