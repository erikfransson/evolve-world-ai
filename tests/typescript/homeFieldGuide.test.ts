// @vitest-environment happy-dom
// @vitest-environment-options { "settings": { "disableCSSFileLoading": true, "handleDisabledFileLoadingAsSuccess": true } }
import { mount } from "../../src/typescript/src/homepage/b/index.ts";
import { COMPANY, Life } from "../../src/typescript/src/homepage/shared/plate/life.ts";
import { REALMS } from "../../src/typescript/src/homepage/shared/plate/realms.ts";
import { growRoots } from "../../src/typescript/src/homepage/shared/plate/roots.ts";
import { AUTHOR, ISSUES, PAGES, REPO } from "../../src/typescript/src/homepage/shared/content.ts";
import { parseFounders } from "../../src/typescript/src/live/founders.ts";
import { CLOCK } from "../../src/typescript/src/sim/maps/clock.ts";
import { VERSION } from "../../src/typescript/src/version.ts";
import { foundersFile, homeStage } from "./homeStage.ts";

const founders = parseFounders(foundersFile);
const byId = (id: string) => founders.find((f) => f.id === id)!;

describe("field guide", () => {
  it("places every founder in the realm the server seeds it in", () => {
    const homes = CLOCK.regions!.filter((r) => r.id !== "commons");
    expect(REALMS.map((r) => r.founder)).toEqual(founders.map((f) => f.id));
    REALMS.forEach((r, i) => {
      const g = homes[i]!;
      expect([r.title, r.hue]).toEqual([g.title, g.hue]);
      expect(r.x).toBeCloseTo(g.x / CLOCK.width, 2);
      expect(r.y).toBeCloseTo(g.y / CLOCK.height, 2);
    });
  });

  it("draws real connections: each one's weight is the brain's own", () => {
    const life = new Life(byId("grazer"), [], 1);
    const roots = growRoots(life);
    const { sizes, weights } = life.subject.creature.brain;
    expect(roots.xs.map((x) => x.length)).toEqual(sizes);
    for (let k = 0; k < roots.weight.length; k++) {
      const l = roots.layer[k]!;
      expect(roots.weight[k]).toBe(weights[l]![roots.to[k]! * sizes[l]! + roots.from[k]!]);
    }
    for (const x of roots.xs) expect(Math.max(...x.map(Math.abs))).toBeLessThanOrEqual(0.5);
  });

  it("keeps a creature on every plate: it moves, nobody is born and the dead are replaced", () => {
    for (const f of founders) {
      const life = new Life(f, founders.filter((o) => o !== f), 3);
      const { x, y } = life.subject.creature.state;
      let far = 0;
      for (let i = 0; i < 1800; i++) {
        life.step();
        far = Math.max(far, Math.hypot(life.subject.creature.state.x - x, life.subject.creature.state.y - y));
      }
      expect(life.eco.births).toBe(0);
      expect(life.eco.population).toBe(COMPANY + 1);
      expect(life.subject.creature.brain.genomeLength).toBe(f.genome.length);
      expect(far).toBeGreaterThan(100);
    }
  });

  it("shows the founders with the facts of the file, and leaves nothing running", async () => {
    const stage = homeStage();
    const root = document.createElement("div");
    document.body.append(root);
    const unmount = mount(root);
    const links = (): (string | null)[] => [...root.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    for (const href of [...Object.values(PAGES).map((p) => p.href), ISSUES, REPO]) expect(links()).toContain(href);
    expect(root.textContent).toContain(VERSION);
    expect(root.textContent).toContain(AUTHOR);
    await vi.waitFor(() => expect(root.querySelectorAll(".plate").length).toBe(founders.length), 5000);
    const plate = root.querySelector("#oracle")!;
    expect(plate.textContent).toContain("12 over 180°");
    expect(plate.textContent).toContain("24 + 24 + 24 + 24");
    expect(plate.textContent).toContain("8 short, 8 long");
    expect(links()).toContain("#oracle");
    stage.play(5);
    expect(stage.running()[0]).toBe(1); // one loop for all of them
    unmount();
    expect(stage.running()).toEqual([0, 0]);
    expect(document.head.querySelectorAll("link").length).toBe(0);
    root.remove();
  });
});
