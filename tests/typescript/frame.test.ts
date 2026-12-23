// @vitest-environment happy-dom
import { pageBody } from "./pageLoader.ts";
import { initDock, initPopovers } from "../../src/typescript/src/ui/dock.ts";
import { initCard } from "../../src/typescript/src/ui/overlays.ts";
import { initLockedPeek, renderRunControls, showRunState } from "../../src/typescript/src/ui/runSession.ts";
import { fillParts } from "../../src/typescript/src/ui/pageParts.ts";

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const layout = (): HTMLElement => document.querySelector<HTMLElement>(".layout")!;

describe("the header of the world pages", () => {
  it.each(["live", "ecosystem", "trials", "arena"])("the build writes the links into %s, with its own marked", (id) => {
    document.body.innerHTML = pageBody(id);
    const links = [...document.querySelectorAll<HTMLAnchorElement>(".worlds a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["../live/", "../ecosystem/", "../trials/", "../arena/"]);
    expect(links.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.getAttribute("href"))).toEqual([`../${id}/`]);
    expect(document.querySelector(".brand")!.getAttribute("href")).toBe("../");
  });
  it("a page that names a part there is not stops the build", () => {
    expect(() => fillParts("<part-tipp>Food</part-tipp>")).toThrow(/tipp/);
    for (const id of ["live", "ecosystem", "trials", "arena"]) expect(pageBody(id)).not.toContain("<part-");
  });
});

describe("the panel beside the world", () => {
  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = pageBody("ecosystem");
  });
  const tab = (pane: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`[data-pane="${pane}"]`)!;
  const shown = (): string[] => [...document.querySelectorAll<HTMLElement>(".pane")].filter((p) => !p.hidden).map((p) => p.id);

  it("shows one tab at a time, by click, by script and with the arrow keys", () => {
    const dock = initDock(layout(), "t.dock");
    tab("world").click();
    expect(shown()).toEqual(["paneWorld"]);
    dock.show("creature");
    expect(shown()).toEqual(["paneCreature"]);
    expect(tab("creature").getAttribute("aria-selected")).toBe("true");
    tab("creature").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(shown()).toEqual(["paneSetup"]);
    expect(document.activeElement).toBe(tab("setup"));
  });

  it("a switch by script moves the focus to the new tab when it was in the pane that hides, and nowhere else", () => {
    const dock = initDock(layout(), "t.dock");
    dock.show("world");
    el("paneWorld").querySelector<HTMLButtonElement>("button")!.focus();
    expect(el("paneWorld").contains(document.activeElement)).toBe(true);
    dock.show("creature");
    expect(document.activeElement).toBe(tab("creature"));
    el("view").focus();
    dock.show("world");
    expect(document.activeElement).toBe(el("view"));
  });

  it("folds away and stays so on the next visit", () => {
    initDock(layout(), "t.dock");
    const button = document.querySelector<HTMLButtonElement>(".dock-toggle")!;
    button.click();
    expect(layout().classList.contains("dock-closed")).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    document.body.innerHTML = pageBody("ecosystem");
    initDock(layout(), "t.dock");
    expect(layout().classList.contains("dock-closed")).toBe(true);
  });

  it("a card on a tab that is not shown asks for no drawing", () => {
    const dock = initDock(layout(), "t.dock");
    el("brainCard").hidden = false;
    const card = initCard(el("brainCard"), "t.brain", false);
    dock.show("creature");
    expect(card.isExpanded()).toBe(true);
    dock.show("world");
    expect(card.isExpanded()).toBe(false);
  });

  it("the run controls hand the focus on when a button goes, and the header names the state", () => {
    const c = { start: el<HTMLButtonElement>("start"), pause: el<HTMLButtonElement>("pause"), reset: el<HTMLButtonElement>("reset"), settings: el<HTMLFieldSetElement>("settings"), form: el<HTMLFormElement>("setup") };
    c.start.focus();
    renderRunControls(c, "running");
    expect(document.activeElement).toBe(c.pause);
    showRunState("paused");
    expect(el("runChip").textContent).toBe("Paused");
    expect(layout().dataset.phase).toBe("paused");
    c.reset.focus();
    renderRunControls(c, "idle");
    expect(document.activeElement).toBe(c.start);
  });

  it("locked settings open on request", () => {
    initLockedPeek();
    const button = document.querySelector<HTMLButtonElement>(".lock-note button")!;
    button.click();
    expect(el("setup").classList.contains("peek")).toBe(true);
    expect(button.textContent).toBe("Hide");
  });

  it("a click elsewhere or Escape closes the view options", () => {
    initPopovers();
    const pop = document.querySelector<HTMLDetailsElement>("details.pop")!;
    pop.open = true;
    pop.querySelector("input")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(pop.open).toBe(true);
    el("view").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(pop.open).toBe(false);
    pop.open = true;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(pop.open).toBe(false);
  });
});
