// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pageBody } from "./pageLoader.ts";

// The time-lapse capture hides the controls of the Live page by selector (tools/timelapse/timelapse.mjs), so its list has to follow the page.

const source = readFileSync(resolve(import.meta.dirname, "../../tools/timelapse/timelapse.mjs"), "utf8");
const hidden = /const HIDE_CSS = `([^{]+)\{display:none!important\}/.exec(source)![1]!;

describe("time-lapse capture of the Live page", () => {
  it("leaves only the world and the clock in the picture", () => {
    document.body.innerHTML = pageBody("live");
    const seen = [...document.querySelectorAll(".banner, .panel, .stage > *, .hud > *")].filter((e) => !e.matches(".hud") && !e.closest(`[hidden]:not(#timer), ${hidden}`));
    expect(seen.map((e) => e.id)).toEqual(["view", "timer"]);
  });

  it("places the clock itself", () => expect(source.includes("#timer{position:fixed!important;top:")).toBe(true));
});
