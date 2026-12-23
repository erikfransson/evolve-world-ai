// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { seedShippedMap } from "../../server/src/shippedMap.ts";
import { decodeMapAsset } from "../../src/typescript/src/live/mapFormat.ts";
import { builtMap, mapSpec, mapVersion } from "../../src/typescript/src/sim/maps/index.ts";

// The server's start from the shipped map file. The refusals run first, in order: a map once seeded or built stays for the process.
const NAME = "clock";
const spec = mapSpec(NAME)!;
const gz = readFileSync(new URL(`../../src/typescript/src/live/maps/${NAME}.bin`, import.meta.url));
const raw = gunzipSync(gz);
const dir = mkdtempSync(join(tmpdir(), "evolve-shippedmap-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const tryFile = (bytes: Uint8Array): string | null => {
  const file = join(dir, "map.bin");
  writeFileSync(file, bytes);
  return seedShippedMap(NAME, file);
};
// The file with one text of its header swapped for another of the same length.
const header = (from: string, to: string): Buffer => {
  const n = raw.readUInt32LE(6);
  const head = raw.toString("utf8", 10, 10 + n);
  expect(head).toContain(from);
  expect(to.length).toBe(from.length);
  const out = Buffer.from(raw);
  out.write(head.replace(from, to), 10, "utf8");
  return out;
};

describe("the server's map from the shipped file", () => {
  it("refuses, with a reason and without seeding anything, a file that is missing, cut, corrupt, too large or of another map, version or size", () => {
    expect(seedShippedMap("nowhere")).toMatch(/no map/);
    expect(seedShippedMap(NAME, join(dir, "none.bin"))).toMatch(/ENOENT/);
    expect(tryFile(gz.subarray(0, gz.length - 1000))).toMatch(/unexpected end/);
    const flipped = Buffer.from(gz);
    flipped[gz.length >> 1]! ^= 0x10;
    expect(tryFile(flipped)).not.toBeNull(); // the inflate or its checksum fails
    expect(tryFile(raw)).toMatch(/header/); // not gzipped
    expect(tryFile(new Uint8Array((8 << 20) + 1))).toMatch(/more than/); // refused by its size, unread
    expect(tryFile(gzipSync(new Uint8Array((32 << 20) + 1)))).toMatch(/larger than/); // small on disk, too large unzipped
    const version = mapVersion(NAME);
    const other = version.replace(/^./, (c) => (c === "0" ? "1" : "0"));
    expect(tryFile(gzipSync(header(version, other)))).toMatch(/not this version/);
    expect(tryFile(gzipSync(header(`"name":"${NAME}"`, `"name":"clocc"`)))).toMatch(/not this version/);
    expect(tryFile(gzipSync(header(`"width":${spec.width}`, `"width":${spec.width - 1}`)))).toMatch(/not this version/);
  });

  it("refuses arrays that do not fit the map", () => {
    const n = raw.readUInt32LE(6);
    const at = (10 + n + 7) & ~7; // the rock section: x, y, r per disc
    const bad = Buffer.from(raw);
    bad.writeDoubleLE(NaN, at);
    expect(tryFile(gzipSync(bad))).toMatch(/rock does not fit/);
    bad.writeDoubleLE(-1e6, at);
    expect(tryFile(gzipSync(bad))).toMatch(/rock does not fit/);
  });

  it("takes the shipped file, so nothing is built (mapAsset.test.ts holds the file equal to a fresh build)", () => {
    const t0 = performance.now();
    expect(seedShippedMap(NAME)).toBeNull();
    const map = builtMap(NAME);
    expect(performance.now() - t0).toBeLessThan(3000); // a build takes several seconds of CPU
    expect(map.stats).toBeUndefined(); // only a build has them
    const a = decodeMapAsset(raw, NAME, spec.width, spec.height)!.parts;
    if (!a.ok) throw new Error("decoded parts");
    expect(map.rock.flatMap((d) => [d.x, d.y, d.r])).toEqual(Array.from(a.rock));
    expect(Buffer.from(map.ground.data).equals(Buffer.from(a.ground))).toBe(true);
    expect(Buffer.from(map.weights.food).equals(Buffer.from(a.food))).toBe(true);
    expect(Buffer.from(map.weights.poison).equals(Buffer.from(a.poison))).toBe(true);
    expect(Buffer.from(map.weights.winter!).equals(Buffer.from(a.winter!))).toBe(true);
  });
});
