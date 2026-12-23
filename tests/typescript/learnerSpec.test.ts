import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_FOUNDERS, loadPoolFile } from "../../src/typescript/src/cliArgs.ts";
import { baselineOf, loadLearners, resolveLearner } from "../../src/typescript/src/learnerSpec.ts";
import { parseFounders } from "../../src/typescript/src/live/founders.ts";
import { creatureFile } from "../../src/typescript/src/sim/rl/creatureFile.ts";
import { DESIGN_PANEL, designLearner } from "../../src/typescript/src/sim/rl/designPanel.ts";
import { poolLearner, randomLearner } from "../../src/typescript/src/sim/rl/env.ts";
import { envById } from "../../src/typescript/src/sim/rl/envs.ts";
import { serialiseLearner } from "../../src/typescript/src/sim/rl/library.ts";

// fail() ends the process with the message on stderr; vitest turns the exit into a throw.
const pool = loadPoolFile(undefined)!;
const founders = parseFounders(JSON.parse(readFileSync(DEFAULT_FOUNDERS, "utf8")));
const training = { envs: [], iterations: 0, from: "", heldStart: null, heldEnd: null, date: "" };
const errors: string[] = [];
let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "learner-spec-"));
  vi.spyOn(console, "error").mockImplementation((m: string) => void errors.push(m));
});
afterAll(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true });
});
const refused = (spec: string, slot?: Parameters<typeof resolveLearner>[1]["slot"]): string => {
  expect(() => resolveLearner(spec, { pool, slot }), spec).toThrow();
  return errors.pop()!;
};

describe("resolveLearner", () => {
  it("reads every kind, a founder by id or name in any case", () => {
    const of = (spec: string) => resolveLearner(spec, { pool }).learner;
    const gentle = founders.find((f) => f.id === "gentle")!;
    for (const spec of ["founder:gentle", "founder:Gentle Grazer", "founder:gentle grazer"]) expect(of(spec), spec).toEqual({ plan: gentle.plan, genome: gentle.genome });
    for (const f of founders) expect(of(`founder:${f.id}`), f.id).toEqual(of(`founder:${f.name}`));
    expect(of("pool:3")).toEqual(poolLearner({ world: "ecosystem" }, pool[3]!));
    expect(of("random:7")).toEqual(randomLearner({ world: "ecosystem", role: 0 }, 7));
    expect(of("random")).toEqual(of("random:1"));
    for (const spec of ["design:p3-mid", "design:p3"]) expect(of(spec), spec).toEqual(designLearner(DESIGN_PANEL[2]!));
  });

  it("reads creature files and plain learner files, and refuses a creature of another kind", () => {
    const hunter = envById("nibble")!, l = randomLearner({ world: "ecosystem", role: 0 }, 2), prey = randomLearner({ world: "hunt", role: 0 }, 2);
    writeFileSync(join(dir, "7.json"), JSON.stringify(serialiseLearner(l)));
    writeFileSync(join(dir, "10.json"), JSON.stringify(creatureFile("forager", "Bug", l, training)));
    writeFileSync(join(dir, "prey.meta.json"), JSON.stringify(creatureFile("prey", "Doe", prey, training)));
    const [plain, saved] = ["7", "10"].map((n) => resolveLearner(`file:${join(dir, n)}.json`, { pool }));
    expect([plain!.name, saved!.name]).toEqual(["7", "Bug"]);
    expect(saved!.learner).toEqual(plain!.learner);
    expect(refused(`file:${join(dir, "prey.meta.json")}`, hunter)).toContain("a prey cannot play in nibble");
    expect(resolveLearner(`file:${join(dir, "prey.meta.json")}`, { pool, slot: { id: "h", world: "hunt", role: 0 } }).name).toBe("Doe");
    expect(loadLearners(dir, DEFAULT_FOUNDERS).map((n) => n.name)).toEqual([`${dir}/7`, `${dir}/10`]); // by number, no .meta.json
    expect(() => baselineOf(dir, DEFAULT_FOUNDERS)).toThrow();
    expect(errors.pop()).toContain("holds 2 learners");
  });

  it("names what is wrong with a spec", () => {
    expect(refused("pool:99999")).toContain("no pool entry 99999");
    expect(refused("founder:nobody")).toContain('no founder "nobody"');
    expect(refused("design:p99")).toContain('no design "p99"');
    expect(refused("random:x")).toContain("random seed");
    expect(refused(`file:${join(dir, "none.json")}`)).toContain("does not exist");
    for (const spec of ["pool", "pool:", "founder:", "design:", "file:", "nonsense:1", ""]) expect(refused(spec), spec).toContain("unknown creature");
  });
});
