// @vitest-environment happy-dom
import { pageBody } from "./pageLoader.ts";
import { genomeLength } from "../../src/typescript/src/sim/brain.ts";
import { DEFAULT_CONFIG } from "../../src/typescript/src/sim/config.ts";
import { trialsSizes } from "../../src/typescript/src/sim/seedPool.ts";
import { planOf } from "../../src/typescript/src/sim/sensors.ts";
import type { GenerationMessage, OutMessage } from "../../src/typescript/src/worker/protocol.ts";

// The Trials page script on its real markup, with a stand-in worker.

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
let worker: { onmessage: ((e: { target: unknown; data: OutMessage }) => void) | null };

const size = genomeLength(trialsSizes(planOf(DEFAULT_CONFIG)));
const generation = (n: number): GenerationMessage => ({
  type: "generation", result: { generation: n, layoutSeed: 5, fitness: new Float64Array([3, 2]), bestIndex: 0, bestFitness: 3, meanFitness: 2.5 }, bestEver: 3,
  genomes: new Float32Array(2 * size), genomeLength: size, populationSize: 2, trajectories: { offsets: new Uint32Array(1), data: new Float32Array(0) },
});

beforeAll(async () => {
  vi.stubGlobal("Worker", class {
    onmessage = null;
    constructor() { worker = this; }
    postMessage(): void {}
    terminate(): void {}
  });
  vi.stubGlobal("ResizeObserver", class { observe(): void {} });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const { get } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
  vi.spyOn(HTMLInputElement.prototype, "value", "get").mockImplementation(function (this: HTMLInputElement) {
    return get!.call(this) || (this.type === "range" ? "1" : ""); // a slider nobody has set yet has a value in a browser
  });
  document.body.innerHTML = pageBody("trials");
  await import("../../src/typescript/src/trials.ts");
});

describe("Trials page", () => {
  it("the brain, the fitness and the clock of a run show from its first generation on, not those of the run before", () => {
    const cards = ["brainCard", "fitnessCard", "timer", "legendCard"].map((id) => $(id));
    for (let run = 0; run < 2; run++) {
      $("start").click();
      expect(cards.filter((c) => !c.hidden).map((c) => c.id)).toEqual([]);
      worker.onmessage!({ target: worker, data: generation(0) });
      expect(cards.filter((c) => c.hidden).map((c) => c.id)).toEqual([]);
      $("reset").click();
    }
  });
});
