// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { showHome, startVariant } from "../../src/typescript/src/homepage/showHome.ts";
import { HOME_VARIANTS } from "../../src/typescript/src/homepage/variant.ts";
import type { HomeEntry } from "../../src/typescript/src/homepage/variant.ts";
import { fillParts } from "../../src/typescript/src/ui/pageParts.ts";
import { homeStage } from "./homeStage.ts";

const page = fillParts(readFileSync(resolve(import.meta.dirname, "../../src/typescript/index.html"), "utf8"));
const designs = ["one", "two"].map((id): HomeEntry => ({ id, load: () => Promise.resolve({ mount: (root) => ((root.textContent = id), () => {}) }) }));

describe("the homepage", () => {
  beforeEach(() => {
    history.replaceState(null, "", "/");
    document.body.innerHTML = `<div id="home"></div>`;
  });
  const host = (): HTMLElement => document.getElementById("home")!;

  it("is Observatory, unless the address names another design", () => {
    expect(startVariant("").id).toBe("a");
    expect(startVariant("?home=b").id).toBe("b");
    expect(startVariant("?home=zzz").id).toBe("a");
  });

  it("shows one design, or reports that it could not and leaves nothing half made", async () => {
    const failed = vi.fn();
    history.replaceState(null, "", "/?home=two");
    await showHome(host(), failed, designs);
    expect([...host().children].map((c) => `${c.className}:${c.textContent}`)).toEqual(["home-two:two"]);
    expect(failed).not.toHaveBeenCalled();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await showHome(host(), failed, [{ id: "bad", load: () => Promise.resolve({ mount: () => { throw new Error("no canvas"); } }) }]);
    expect(host().children).toHaveLength(0);
    expect(failed).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("carries the site's header in its html, with links that start from the homepage", () => {
    document.body.innerHTML = /<header[\s\S]*?<\/header>/.exec(page)![0];
    expect([...document.querySelectorAll(".worlds a")].map((a) => a.getAttribute("href"))).toEqual(["./live/", "./ecosystem/", "./trials/", "./arena/"]);
    expect(document.querySelector("[aria-current]")).toBeNull();
  });

  it("marks the world in the header that the section on screen leads to", async () => {
    homeStage({ inView: false });
    let report!: (entries: object[]) => void;
    const middle = { observe: vi.fn(), disconnect: vi.fn() };
    const Other = IntersectionObserver;
    vi.stubGlobal("IntersectionObserver", function (cb: (e: object[]) => void, options?: { rootMargin?: string }) {
      if (options?.rootMargin !== "-50% 0px") return new Other(cb as never);
      report = cb;
      return middle;
    });
    document.body.innerHTML = `${/<header[\s\S]*?<\/header>/.exec(page)![0]}<div id="home"></div>`;
    const unmount = (await HOME_VARIANTS[0]!.load()).mount(host());
    const here = (): string[] => [...document.querySelectorAll<HTMLElement>(".worlds .here")].map((a) => a.dataset.world!);
    const section = (world: string): Element => host().querySelector(`section[data-world="${world}"]`)!;
    expect(middle.observe).toHaveBeenCalledTimes(5);
    report([{ target: section("live"), isIntersecting: true }, { target: host().querySelector(".brains")!, isIntersecting: false }]);
    expect(here()).toEqual(["live"]);
    report([{ target: section("live"), isIntersecting: false }, { target: section("trials"), isIntersecting: true }]);
    expect(here()).toEqual(["trials"]);
    unmount();
    expect(middle.disconnect).toHaveBeenCalled();
  });
});
