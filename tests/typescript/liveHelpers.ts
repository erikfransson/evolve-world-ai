import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveConfig } from "../../server/src/config.ts";
import type { EcoConfig } from "../../src/typescript/src/sim/ecoConfig.ts";

// The live settings on a small world, so a test builds and saves one in milliseconds.
export function smallConfig(): EcoConfig {
  const c = structuredClone(liveConfig);
  c.world.map = "";
  c.world.width = 2000;
  c.world.height = 1300;
  c.eco.initialPopulation = 40;
  c.eco.wasm = false;
  return c;
}

// A temp folder that is removed when the test file ends, also after a failed test (a failed removal is ignored).
const scratch: string[] = [];
export function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of scratch.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});
