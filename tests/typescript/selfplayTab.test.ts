// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pageBody } from "./pageLoader.ts";
import { initSelfPlayTab } from "../../src/typescript/src/ui/selfplayTab.ts";
import type { SelfPlayIn, SelfPlayOut } from "../../src/typescript/src/worker/selfPlayProtocol.ts";
import type { RoundLog } from "../../src/typescript/src/sim/rl/selfplayCore.ts";

// The real Arena markup with a stand-in worker: what the tab sends on each button, and what the page shows of the worker's messages.

const foundersJson = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../src/typescript/public/live-founders.json"), "utf8"));
const sent: SelfPlayIn[] = [];
let plan: Extract<SelfPlayIn, { type: "start" }>["learner"]["plan"];
let fake: { onmessage: ((e: { data: SelfPlayOut }) => void) | null; terminated: boolean } | null = null;
class FakeWorker {
  onmessage: ((e: { data: SelfPlayOut }) => void) | null = null;
  onerror: unknown = null;
  terminated = false;
  constructor() {
    fake = this;
  }
  postMessage(m: SelfPlayIn): void {
    sent.push(m);
  }
  terminate(): void {
    this.terminated = true;
  }
}
const reply = (m: SelfPlayOut): void => fake!.onmessage!({ data: m });
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const click = (id: string): void => void $(id).dispatchEvent(new Event("click", { bubbles: true }));
const tick = (): Promise<void> => new Promise((done) => setTimeout(done, 0));
const score = (survival: number) => ({ survival, foodPerMin: 5, poisonPerMin: 1 });
const log = (round: number): RoundLog => ({
  round, updates: round, worlds: 4, samples: 10, bodies: 4, mainLife: 50, mainLifeShare: 0.7, learnLife: 50, food: 2, foodPerMin: 3, killsPerMin: 0.1, poisonPerMin: 0.4, poison: 1,
  regimes: { plains: 3, famine: 1 }, opponents: { "founder:grazer": 3, h250: 1 }, train: 1, kl: 0, thrust: 0, brake: 0, lr: 0.003, logStd: [0, 0], explainedVar: 0, clipFrac: 0, gradNorm: 0, saturated: [0], thetaNorm: 1, learnSec: 0, forgetting: 0, cycling: 0, snapshot: null, cpu: 0, wall: 2,
});

beforeAll(async () => {
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("Option", function (text: string, value: string) { // happy-dom has no Option constructor
    return Object.assign(document.createElement("option"), { textContent: text, value });
  });
  vi.stubGlobal("ResizeObserver", class { observe(): void {} });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("fetch", async (url: string) => ({ ok: true, json: async () => (String(url).includes("founders") ? foundersJson : null) }));
  document.body.innerHTML = pageBody("arena");
  initSelfPlayTab({ pool: "http://x/pool.json", founders: "http://x/live-founders.json", library: "http://x/library.json" }, () => {});
  await vi.waitFor(() => expect($<HTMLSelectElement>("spFounder").options.length).toBeGreaterThan(0));
});

describe("Self-play tab", () => {
  it("opens with every world type ticked and described, the Recommended preset and Start ready once founders loaded", () => {
    const boxes = [...document.querySelectorAll<HTMLInputElement>("#spRegimes input")];
    expect(boxes).toHaveLength(14);
    expect(boxes.filter((b) => b.checked)).toHaveLength(8); // the six extra world types are opt-in
    expect(boxes.filter((b) => !b.checked).map((b) => b.value)).toEqual(["ambush", "explore", "predation", "hunt", "search", "roam"]);
    expect(document.querySelectorAll("#spRegimes small")).toHaveLength(14);
    expect($("spRegimeCount").textContent).toBe("8 of 14");
    expect(document.querySelector<HTMLInputElement>("input[name=spPreset]:checked")!.value).toBe("recommended");
    expect($<HTMLSelectElement>("spFounder").options.length).toBeGreaterThan(0);
    expect($<HTMLButtonElement>("spStart").disabled).toBe(false);
  });

  it("a preset fills the settings, and editing one away from it shows Custom", () => {
    const gentle = document.querySelector<HTMLInputElement>("input[name=spPreset][value=gentle]")!;
    gentle.checked = true;
    gentle.dispatchEvent(new Event("change", { bubbles: true }));
    expect($<HTMLInputElement>("spEpochs").value).toBe("2");
    expect($("spPresetDesc").textContent).toMatch(/Learning rate 0.001/);
    $<HTMLInputElement>("spEpochs").value = "3";
    $("spSetup").dispatchEvent(new Event("input", { bubbles: true }));
    expect($("spPresetDesc").textContent).toBe("Custom settings.");
    expect(document.querySelector("input[name=spPreset]:checked")).toBeNull();
    const rec = document.querySelector<HTMLInputElement>("input[name=spPreset][value=recommended]")!;
    rec.checked = true;
    rec.dispatchEvent(new Event("change", { bubbles: true }));
    expect($<HTMLInputElement>("spEpochs").value).toBe("4");
  });

  it("with no world type ticked Start is off and says why", () => {
    click("spRegimesNone");
    expect($<HTMLButtonElement>("spStart").disabled).toBe(true);
    expect($("spStartNote").textContent).toMatch(/at least one world type/);
    click("spRegimesAll");
    expect($<HTMLButtonElement>("spStart").disabled).toBe(false);
    expect($("spRegimeCount").textContent).toBe("14 of 14");
  });

  it("suggests a kill bonus when predation is ticked and applies it on request", () => {
    const predation = document.querySelector<HTMLInputElement>('#spRegimes input[value=predation]')!;
    const hunt = document.querySelector<HTMLInputElement>('#spRegimes input[value=hunt]')!;
    predation.checked = false;
    hunt.checked = false;
    $("spRegimes").dispatchEvent(new Event("change", { bubbles: true }));
    expect($("spKillHint").hidden).toBe(true);
    hunt.checked = true; // hunt worlds pay a kill 60 energy too
    $("spRegimes").dispatchEvent(new Event("change", { bubbles: true }));
    expect($("spKillHint").hidden).toBe(false);
    hunt.checked = false;
    predation.checked = true;
    $("spRegimes").dispatchEvent(new Event("change", { bubbles: true }));
    expect($("spKillHint").hidden).toBe(false);
    expect($<HTMLInputElement>("spKill").value).toBe("0");
    click("spKillSet");
    expect($<HTMLInputElement>("spKill").value).toBe("0.36");
    expect($("spKillHint").hidden).toBe(true);
    predation.checked = false;
    $("spRegimes").dispatchEvent(new Event("change", { bubbles: true }));
    $<HTMLInputElement>("spKill").value = "0";
    $("spSetup").dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("Start sends the creature, the ticked world types and the settings, and a run shows its messages", () => {
    const boxes = [...document.querySelectorAll<HTMLInputElement>("#spRegimes input")];
    boxes.forEach((b) => (b.checked = b.value === "plains" || b.value === "brawl"));
    $("spRegimes").dispatchEvent(new Event("change", { bubbles: true }));
    click("spStart");
    const start = sent.at(-1)!;
    expect(start.type).toBe("start");
    if (start.type !== "start") return;
    plan = start.learner.plan;
    expect(start.settings).toMatchObject({ regimes: ["plains", "brawl"], lr: 3e-3, epochs: 4, foodReward: 0.3, killReward: 0, poisonCost: 0.3, sampleCap: 0, minibatch: 1024, lrDecay: 300, lrEnd: 0.1, anchor: 0.002 });
    expect(start).toMatchObject({ leagueFounders: true, rounds: 0, heldEvery: 10 });
    expect(start.learner.genome.length).toBeGreaterThan(0);
    expect($("spSummary").textContent).toMatch(/· founder /); // the source is shown, not sent
    expect($("spPhase").textContent).toBe("Training");
    expect($<HTMLFieldSetElement>("spCreature").disabled).toBe(true); // settings lock while it runs
    expect($<HTMLButtonElement>("spStart").disabled).toBe(true);
    expect($<HTMLButtonElement>("spSaveFile").disabled).toBe(true); // nothing to save before the first creature arrives

    reply({ type: "ready", held: score(0.6), members: 9, poolMissing: false, foundersMissing: false });
    reply({ type: "learner", round: 0, which: "best", learner: { plan: start.learner.plan, genome: start.learner.genome } });
    reply({ type: "round", log: log(1) });
    reply({ type: "held", round: 1, score: score(0.65), best: true });
    reply({ type: "learner", round: 1, which: "best", learner: { plan: start.learner.plan, genome: start.learner.genome } });
    reply({ type: "league", round: 1, rows: [{ id: "founder:grazer", role: "founder", w: 0.4, met: 4 }, { id: "main", role: "main", w: 0.6, met: 4 }] });
    expect($("spHeld").textContent).toMatch(/^0\.650\+0\.050/);
    expect($("spStartHeld").textContent).toBe("0.600");
    expect($("spBestHeld").textContent).toBe("0.650");
    expect($("spRoundNow").textContent).toBe("1");
    expect($("spShare").textContent).toBe("0.700");
    expect($("spStandings").querySelectorAll("tbody tr")).toHaveLength(2);
    expect($("spStandings").querySelector("tbody tr td")!.textContent).toBe("main"); // best first
    expect($("spOpponents").textContent).toMatch(/grazer/);
    expect($("spOpponents").textContent).toMatch(/own snapshots/);
    expect($("spWorldMix").textContent).toMatch(/Plains/);
    expect($<HTMLButtonElement>("spSaveFile").disabled).toBe(false);
  });

  it("Pause and Resume go to the worker, Stop waits for its done and then Start works again", () => {
    click("spPause");
    expect(sent.at(-1)).toEqual({ type: "pause" });
    expect($("spPhase").textContent).toBe("Paused");
    expect($("spPause").textContent).toBe("Resume");
    click("spPause");
    expect(sent.at(-1)).toEqual({ type: "resume" });
    click("spStop");
    expect(sent.at(-1)).toEqual({ type: "stop" });
    expect($("spPhase").textContent).toBe("Stopping…");
    expect($<HTMLButtonElement>("spStart").disabled).toBe(true);
    reply({ type: "learner", round: 1, which: "latest", learner: { plan, genome: [] } });
    reply({ type: "done", round: 1 });
    expect($("spPhase").textContent).toBe("Finished");
    expect($<HTMLButtonElement>("spStart").disabled).toBe(false);
    expect(fake!.terminated).toBe(true);
  });

  it("a worker error stops the run with its message, and Reset clears the results", () => {
    click("spStart");
    reply({ type: "error", message: "boom" });
    expect($("spNote").textContent).toBe("Training stopped: boom");
    expect($("spPhase").textContent).not.toBe("Training");
    $("spReset").focus();
    click("spReset");
    expect(document.activeElement).toBe($("spStart")); // Reset is not shown any more
    expect($("spNote").textContent).toBe("");
    expect($("spResults").hidden).toBe(true);
    expect($("spRoundNow").textContent).toBe("0");
  });
});
