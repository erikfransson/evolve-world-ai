import { COMPANY, Life } from "../../src/typescript/src/homepage/plate/life.ts";
import { REALMS } from "../../src/typescript/src/homepage/plate/realms.ts";
import { growRoots } from "../../src/typescript/src/homepage/plate/roots.ts";
import { parseFounders } from "../../src/typescript/src/live/founders.ts";
import { CLOCK } from "../../src/typescript/src/sim/maps/clock.ts";
import { foundersFile } from "./homeStage.ts";

const founders = parseFounders(foundersFile);
const byId = (id: string) => founders.find((f) => f.id === id)!;

describe("the founders' plates", () => {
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
});
