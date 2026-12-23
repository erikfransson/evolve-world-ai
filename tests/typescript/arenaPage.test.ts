// @vitest-environment happy-dom
import { pageBody } from "./pageLoader.ts";

// The Arena page script on its real markup, with stand-in workers that never answer.

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const click = (e: Element): void => void e.dispatchEvent(new Event("click", { bubbles: true }));

beforeAll(async () => {
  vi.stubGlobal("Worker", class { postMessage(): void {} terminate(): void {} });
  vi.stubGlobal("Option", function (text: string, value: string) { // happy-dom has no Option constructor
    return Object.assign(document.createElement("option"), { textContent: text, value });
  });
  vi.stubGlobal("ResizeObserver", class { observe(): void {} });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("fetch", async () => ({ ok: false, json: async () => null }));
  document.body.innerHTML = pageBody("arena");
  await import("../../src/typescript/src/arena.ts");
});

describe("Arena page", () => {
  it("removing a chosen custom environment updates the tiles", () => {
    click($("addCustom"));
    click(document.querySelector(".gallery-group .group-actions button")!); // any choice redraws the tiles with the new one in
    const chosen = (): number => Number(/^(\d+) chosen/.exec($("tilesInfo").textContent!)?.[1]);
    const before = chosen();
    click(document.querySelector(".env-card .env-del")!);
    expect(document.querySelector(".env-card .env-del")).toBeNull();
    expect(chosen()).toBe(before - 1);
  });

  it("Show opens the locked settings of its own section", () => {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".lock-note button")];
    expect(buttons.map((b) => b.closest("form")!.id)).toEqual(["setup", "spSetup"]);
    for (const b of buttons) {
      click(b);
      expect([b.closest("form")!.classList.contains("peek"), b.textContent, b.getAttribute("aria-expanded")]).toEqual([true, "Hide", "true"]);
      click(b);
      expect([b.closest("form")!.classList.contains("peek"), b.textContent]).toEqual([false, "Show"]);
    }
  });

  it("Escape or a click elsewhere closes Save, a click in it does not", () => {
    for (const id of ["savePop", "spSavePop"]) {
      const save = $<HTMLDetailsElement>(id);
      save.open = true;
      save.querySelector("input")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(save.open).toBe(true);
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      expect(save.open).toBe(false);
      save.open = true;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(save.open).toBe(false);
    }
  });

  it("the settings tabs move with the arrow keys and the numbered steps", () => {
    const tabs = [...document.querySelectorAll<HTMLButtonElement>("#rlPage .dock-tabs button")];
    const shown = (): string[] => ["settings", "envSettings", "runSettings"].filter((id) => !$(id).hidden);
    expect(shown()).toEqual(["settings"]);
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(shown()).toEqual(["envSettings"]);
    expect(document.activeElement).toBe(tabs[1]);
    click(document.querySelectorAll(".step")[2]!);
    expect(shown()).toEqual(["runSettings"]);
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
  });

  it("Start and Reset hand the focus to the button that takes their place", () => {
    $("start").focus();
    click($("start"));
    expect(document.activeElement).toBe($("pause"));
    $("reset").focus();
    click($("reset"));
    expect(document.activeElement).toBe($("start"));
  });
});
