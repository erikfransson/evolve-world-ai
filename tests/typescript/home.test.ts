// @vitest-environment happy-dom
// @vitest-environment-options { "settings": { "disableCSSFileLoading": true, "handleDisabledFileLoadingAsSuccess": true } }
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mount } from "../../src/typescript/src/homepage/index.ts";
import { fillParts } from "../../src/typescript/src/ui/pageParts.ts";
import { VERSION } from "../../src/typescript/src/version.ts";
import { homeStage } from "./homeStage.ts";

const src = resolve(import.meta.dirname, "../../src/typescript");
const page = fillParts(readFileSync(resolve(src, "index.html"), "utf8"));
const WORLDS = ["live/", "ecosystem/", "trials/", "arena/"];

describe("the homepage", () => {
  beforeEach(() => {
    document.body.innerHTML = /<body>([\s\S]*?)<script/.exec(page)![1]!;
  });
  const home = (): HTMLElement => document.getElementById("home")!;

  it("links every page, draws on every canvas, moves, and leaves nothing running after its stop", async () => {
    const stage = homeStage();
    const stop = mount(home());
    const links = [...home().querySelectorAll("a")].map((a) => a.getAttribute("href"));
    for (const href of [...WORLDS, "https://github.com/erikfransson/evolve-world-ai", "https://github.com/erikfransson/evolve-world-ai/issues"]) expect(links).toContain(href);
    expect(home().querySelector("footer")!.textContent).toContain(VERSION);

    await vi.waitFor(() => { // some sections load after the first screen
      stage.play(1);
      expect([...home().querySelectorAll("canvas")].filter((c) => stage.drawn(c) === 0).map((c) => c.outerHTML)).toEqual([]);
    }, 10_000);
    const first = stage.drawn();
    stage.play(5);
    expect(stage.drawn()).toBeGreaterThan(first);

    stop();
    expect(stage.running()).toEqual([0, 0]);
    const last = stage.drawn();
    document.dispatchEvent(new Event("visibilitychange"));
    expect([stage.drawn(), ...stage.running()]).toEqual([last, 0, 0]);
  });

  it("shows the plain page and leaves nothing half made when it cannot start", async () => {
    homeStage();
    vi.stubGlobal("matchMedia", () => { throw new Error("no matchMedia"); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await import("../../src/typescript/src/landing.ts");
    await vi.waitFor(() => expect(document.getElementById("homePlain")!.classList.contains("show")).toBe(true));
    expect(home().children).toHaveLength(0);
  });

  it("carries the site's header in its html, with links that start from the homepage", () => {
    expect([...document.querySelectorAll(".worlds a")].map((a) => a.getAttribute("href"))).toEqual(WORLDS.map((w) => `./${w}`));
    expect(document.querySelector("[aria-current]")).toBeNull();
  });

  it("marks the world in the header that the section on screen leads to", () => {
    homeStage({ inView: false });
    let report!: (entries: object[]) => void;
    const middle = { observe: vi.fn(), disconnect: vi.fn() };
    const Other = IntersectionObserver;
    vi.stubGlobal("IntersectionObserver", function (cb: (e: object[]) => void, options?: { rootMargin?: string }) {
      if (options?.rootMargin !== "-50% 0px") return new Other(cb as never);
      report = cb;
      return middle;
    });
    const stop = mount(home());
    const here = (): string[] => [...document.querySelectorAll<HTMLElement>(".worlds .here")].map((a) => a.dataset.world!);
    const section = (world: string): Element => home().querySelector(`section[data-world="${world}"]`)!;
    expect(middle.observe).toHaveBeenCalledTimes(5);
    report([{ target: section("live"), isIntersecting: true }, { target: home().querySelector(".brains")!, isIntersecting: false }]);
    expect(here()).toEqual(["live"]);
    report([{ target: section("live"), isIntersecting: false }, { target: section("trials"), isIntersecting: true }]);
    expect(here()).toEqual(["trials"]);
    stop();
    expect(middle.disconnect).toHaveBeenCalled();
  });

  it("keeps its styles away from the header", () => {
    const css = readFileSync(resolve(src, "src/homepage/observatory.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    let depth = 0;
    let head = "";
    const heads: string[] = []; // of the top-level rules
    for (const c of css) {
      if (c === "{" && depth++ === 0) heads.push(head.trim());
      else if (c === "}" && --depth === 0) head = "";
      else if (depth === 0) head += c;
    }
    expect(heads).toEqual([".observatory"]);
  });
});
