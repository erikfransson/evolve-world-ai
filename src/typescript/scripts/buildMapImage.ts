// Renders the Live map's ground pictures with the page's own drawing code in headless Chrome and writes them to src/live/maps/:
// <name>-ground-<scale>.webp per BACKDROP_SCALES, <name>-ground-preview.webp, <name>-ground-winter.png, and <name>-ground.json with the hashes mapImage.test.ts checks, so
// a change to the map or to the drawing code fails the tests until this is run again. Run from src/typescript, after scripts/buildMapAsset.ts:
//   node scripts/buildMapImage.ts            (CHROME=/path/to/chrome to pick the browser)
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pageOutput } from "./chromePage.ts";
import { groundImageHashes } from "./mapImageHash.ts";
import { LIVE_MAP } from "../src/live/mapTerrain.ts";

const NAME = process.env.MAP ?? LIVE_MAP;
const root = new URL("..", import.meta.url).pathname;
const out = (f: string): string => join(process.env.OUT ?? join(root, "src/live/maps"), f); // OUT: write elsewhere, e.g. for draft previews

const images = await pageOutput<Record<string, string>>(`scripts/mapImage.html?map=${NAME}&q=${process.env.Q ?? 0.85}`);
for (const [key, url] of Object.entries(images)) {
  const file = out(`${NAME}-ground-${key}.${key === "winter" ? "png" : "webp"}`);
  const bytes = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
  writeFileSync(file, bytes);
  console.log(`${file}: ${bytes.length} bytes`);
}
if (!process.env.OUT) writeFileSync(out(`${NAME}-ground.json`), JSON.stringify(groundImageHashes(NAME), null, 1) + "\n");
