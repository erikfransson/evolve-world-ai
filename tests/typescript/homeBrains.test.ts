// @vitest-environment happy-dom
import { brainLayers } from "../../src/typescript/src/homepage/a/brains.ts";
import { runLayers } from "../../src/typescript/src/homepage/a/loop.ts";
import { parseFounders } from "../../src/typescript/src/live/founders.ts";
import { foundersFile, homeStage } from "./homeStage.ts";

const founders = parseFounders(foundersFile);

describe("six families, six brains", () => {
  const build = (still = false) => {
    homeStage();
    document.body.innerHTML = `<section hidden><strong class="name"></strong><span class="home"></span><span class="facts"></span><canvas class="star"></canvas><div class="picks"></div></section>`;
    const section = document.querySelector("section")!;
    const redraw = vi.fn();
    const [star, ...thumbs] = brainLayers(section, founders, () => still, new AbortController().signal, redraw);
    const buttons = [...section.querySelectorAll<HTMLButtonElement>(".picks button")];
    const show = (seconds: number): void => { for (let t = 0; t < seconds; t += 0.1) star!.draw(star!.canvas.getContext("2d")!, 400, 500, 0.1); };
    return { section, thumbs, buttons, show, redraw, name: () => section.querySelector(".name")!.textContent, pressed: () => buttons.filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent) };
  };

  it("starts with the biggest brain and says what the founders file says", () => {
    const p = build();
    expect(p.section.hidden).toBe(false);
    expect(p.buttons.map((b) => b.textContent)).toEqual(founders.map((f) => f.name));
    expect(p.thumbs).toHaveLength(founders.length);
    expect(p.name()).toBe("Oracle");
    expect(p.section.querySelector(".home")!.textContent).toBe("The Blight");
    expect(p.section.querySelector(".facts")!.textContent).toBe("12 rays, 96 neurons, 4,506 weights");
  });

  it("shows the next family after a while, and stays with one the visitor chose", () => {
    const p = build();
    p.show(17);
    const next = founders[(founders.findIndex((f) => f.id === "oracle") + 1) % founders.length]!.name;
    expect([p.name(), ...p.pressed()]).toEqual([next, next]);
    p.buttons[0]!.click();
    expect(p.redraw).toHaveBeenCalled(); // with reduced motion nothing else would draw it
    p.show(20);
    expect([p.name(), ...p.pressed()]).toEqual([founders[0]!.name, founders[0]!.name]);
  });

  it("keeps the moving canvas going when a drawing that never moves takes up more of the window", () => {
    const stage = homeStage();
    const layer = (height: number, fixed?: boolean) => {
      const canvas = document.createElement("canvas");
      canvas.getBoundingClientRect = () => new DOMRect(0, 0, 100, height);
      return { canvas, maxDpr: 1, fixed, draw: vi.fn() };
    };
    const moving = layer(50);
    const drawing = layer(300, true);
    const loop = runLayers([moving, drawing], () => {});
    const before = [moving.draw.mock.calls.length, drawing.draw.mock.calls.length];
    stage.play(5);
    expect([moving.draw.mock.calls.length, drawing.draw.mock.calls.length]).toEqual([before[0]! + 5, before[1]]);
    loop.redraw();
    expect(drawing.draw.mock.calls.length).toBe(before[1]! + 1);
    loop.stop();
  });
});
