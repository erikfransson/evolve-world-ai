// Renders the Live map for the landing page's Live World card with the page's own drawing code in headless Chrome and writes
// src/ui/landing/live-map.webp and liveMapGrid.ts. Run from src/typescript after the map or its drawing code changes:
//   node scripts/landing/buildLandingMap.ts            (MAP=<name> for another map, CHROME=/path/to/chrome to pick the browser)
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LIVE_MAP } from "../../src/live/mapTerrain.ts";
import { pageOutput } from "../chromePage.ts";

const NAME = process.env.MAP ?? LIVE_MAP;
const root = new URL("../..", import.meta.url).pathname;
const out = (f: string): string => join(root, "src/ui/landing", f);

const images = await pageOutput<{ webp: string; grid: string; GW: number; GH: number; title: string }>(`scripts/landing/mapshot.html?map=${NAME}`);
writeFileSync(out("live-map.webp"), Buffer.from(images.webp.slice(images.webp.indexOf(",") + 1), "base64"));
writeFileSync(
  out("liveMapGrid.ts"),
  `// The Live map (${images.title}) on a ${images.GW} x ${images.GH} grid for the Live World card, one byte a cell: rock (bit 7), poison 0-7 (bits 4-6), food 0-15 (bits 0-3).\n` +
    `// Sampled from the real map together with live-map.webp by scripts/landing/buildLandingMap.ts; run it again if the map changes.\n` +
    `export const GRID_W = ${images.GW};\nexport const GRID_H = ${images.GH};\nexport const GRID = "${images.grid}";\n`,
);
console.log(`${NAME}: wrote live-map.webp and liveMapGrid.ts`);
