import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const generator = fileURLToPath(new URL("../../src/typescript/scripts/maps/clock.mjs", import.meta.url));
const spec = fileURLToPath(new URL("../../src/typescript/src/sim/maps/clock.ts", import.meta.url));

describe("clock map generator", () => {
  it("emits exactly the committed clock.ts (edit the generator, then regenerate)", () => {
    const out = execFileSync(process.execPath, [generator], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] });
    expect(out === readFileSync(spec, "utf8")).toBe(true);
  });
});
