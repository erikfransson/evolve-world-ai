// @vitest-environment happy-dom
// @vitest-environment-options { "settings": { "disableCSSFileLoading": true, "handleDisabledFileLoadingAsSuccess": true } }
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { PAGES } from "../../src/typescript/src/homepage/shared/content.ts";
import { HOME_VARIANTS } from "../../src/typescript/src/homepage/variant.ts";
import { homeStage } from "./homeStage.ts";

describe.each(HOME_VARIANTS.map((v) => [v.id, v] as const))("homepage design %s", (id, entry) => {
  it("links every page, draws on every canvas, moves, and leaves nothing running after unmount", async () => {
    const stage = homeStage();
    const root = document.createElement("div");
    document.body.append(root);
    const unmount = (await entry.load()).mount(root);
    const links = [...root.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    for (const p of Object.values(PAGES)) expect(links).toContain(p.href);

    await vi.waitFor(() => { // some sections load after the first screen
      stage.play(1);
      expect([...root.querySelectorAll("canvas")].filter((c) => stage.drawn(c) === 0).map((c) => c.outerHTML)).toEqual([]);
    }, 10_000);
    const first = stage.drawn();
    stage.play(5);
    expect(stage.drawn()).toBeGreaterThan(first);

    unmount();
    expect(stage.running()).toEqual([0, 0]);
    const last = stage.drawn();
    document.dispatchEvent(new Event("visibilitychange"));
    expect([stage.drawn(), ...stage.running()]).toEqual([last, 0, 0]);
    root.remove();
  });

  it("keeps its styles to itself", () => {
    const dir = resolve(process.cwd(), "src/homepage", id);
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".css"))) {
      const css = readFileSync(resolve(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      let depth = 0;
      let head = "";
      for (const c of css) { // top-level rules only
        if (c === "{") {
          if (depth++ === 0) expect(head.trim()).toMatch(new RegExp(`^(\\.home-${id}\\b|@keyframes home-${id}-|@font-face)`));
        } else if (c === "}") {
          if (--depth === 0) head = "";
        } else if (depth === 0) head += c;
      }
    }
  });
});
