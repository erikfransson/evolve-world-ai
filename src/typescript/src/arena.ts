import "./base.css";
import "./frame.css";
import "./style.css";
import "./ecosystem.css";
import "./arena.css";
import { layerSizes, randomGenome } from "./sim/brain.ts";
import { createRng } from "./sim/rng.ts";
import { loadPool } from "./sim/seedPool.ts";
import { parseFounders } from "./live/founders.ts";
import type { Founder } from "./live/founders.ts";
import type { PoolEntry } from "./sim/seedPool.ts";
import { TRAINED_START_WARMUP, layoutConfig, libraryFits, poolLearner } from "./sim/rl/env.ts";
import type { EnvSpec, Learner, Rivals } from "./sim/rl/env.ts";
import { ENVS, RECOMMENDED_MIX } from "./sim/rl/envs.ts";
import { KINDS, MAX_FILE_BYTES, creatureFile, fileLearner, parseCreatureFile } from "./sim/rl/creatureFile.ts";
import type { CreatureFile, CreatureKind } from "./sim/rl/creatureFile.ts";
import { serialiseLearner } from "./sim/rl/library.ts";
import type { StoredLearner } from "./sim/rl/library.ts";
import { planUpkeep } from "./sim/sensors.ts";
import type { BodyPlan } from "./sim/sensors.ts";
import { BrainView } from "./ui/brainView.ts";
import { energyBudget, f1, renderEnergy } from "./ui/energyCard.ts";
import type { RlInMessage, RlIteration, RlOutMessage, TrainMethod } from "./worker/rlProtocol.ts";
import { ARENA_HELD_SEEDS } from "./worker/rlProtocol.ts";
import { BrainReplay } from "./ui/arenaBrain.ts";
import { DEFAULT_DESIGN, DEFAULT_RUN, DESIGN_FORM, RUN_FORM, TRAINED_BP_LR, designPlan, planDesign, startOptions, trainedStart, trainingRecord } from "./ui/arenaForm.ts";
import { ARENA_KIND, bestFounder, change, customEnv, envsForKind, kindRejection, planSummary } from "./ui/arenaPick.ts";
import { FAVOURITES_KEY, addFavourite, loadFavourites, loadSpeed, removeFavourite, saveSpeed } from "./ui/arenaStore.ts";
import { drawCreaturePreview } from "./ui/creaturePreview.ts";
import { PreviewScene } from "./ui/previewScene.ts";
import { fitCanvas } from "./ui/canvas.ts";
import { TileGrid } from "./ui/arenaTiles.ts";
import type { Badge, Show } from "./ui/arenaTiles.ts";
import { PHASE_TEXT, displayOrder, gridColumns, layoutsPerEnv, pageOf, phaseOf, unshownEnvs } from "./ui/arenaLayout.ts";
import type { Recording } from "./sim/rl/recording.ts";
import { Zoom } from "./ui/arenaZoom.ts";
import { EnvGallery } from "./ui/envGallery.ts";
import { mixPick, setEnvs, summaryLine, toggleEnv } from "./ui/envSelect.ts";
import type { PreviewIn, PreviewOut } from "./worker/envPreviewWorker.ts";
import { $, durationText } from "./ui/page.ts";
import { buildForm } from "./ui/settingsForm.ts";
import { RewardGraph } from "./ui/rewardGraph.ts";
import { downloadJson } from "./ui/download.ts";
import { bindGentle } from "./ui/gentle.ts";
import { siteUpdated } from "./ui/staleSite.ts";
import { initDock, initPopovers } from "./ui/dock.ts";
import { handFocusOn, initLockedPeek } from "./ui/runSession.ts";
import { initTooltips } from "./ui/tooltip.ts";

// public/pool.json and rl/library.json sit at the site root, one level above this page.
const POOL_URL = new URL("../pool.json", document.baseURI).href;
const FOUNDERS_URL = new URL("../live-founders.json", document.baseURI).href;
const LIBRARY_URL = new URL("../rl/library.json", document.baseURI).href;
const DECAY = 0.005;

type RunState = "idle" | "running" | "paused";
type Source = "design" | "founders" | "pool" | "import" | "saved";

let state: RunState = "idle";
let worker: Worker | null = null;
let pool: PoolEntry[] = [];
let founders: Founder[] = []; // the Live World's starter founders (#39), foragers like ARENA_KIND
let imported: CreatureFile | null = null;
let favourites: CreatureFile[] = [];
const customs: EnvSpec[] = [];
const DEFAULT_ENV = "nibble";
let picked = new Set<string>();
let seeded = false; // the default env is picked once, so Clear all can leave none
let customCount = 0;

// The run in progress or just finished.
interface Run {
  kind: CreatureKind;
  method: TrainMethod;
  envs: EnvSpec[];
  plan: BodyPlan;
  from: string;
  iterations: number;
  its: RlIteration[];
  poisonCost: number | null; // ES only, put in the saved file
  startHeld: number | null;
  startPerEnv: number[] | null;
  latest: { iter: number; learner: StoredLearner } | null;
  nextEnvs: EnvSpec[] | null; // sent while paused; they become envs when the worker confirms with "rebased", so earlier shows keep their names
}
let run: Run | null = null;

const tilesBox = $("tileGrid"); // not "tiles": that is the run form's replays field
const grid = new TileGrid(tilesBox);
const zoom = new Zoom(grid, $("zoom"), { canvas: $<HTMLCanvasElement>("zoomCanvas"), title: $("zoomTitle"), stats: $("zoomStats") }, $("zoomClose"));
const brainReplay = new BrainReplay($<HTMLCanvasElement>("brainView"));
const graph = new RewardGraph($<HTMLCanvasElement>("rewardView"));
const startBtn = $<HTMLButtonElement>("start");
const pauseBtn = $<HTMLButtonElement>("pause");
const resetBtn = $<HTMLButtonElement>("reset");
const settings = $<HTMLFieldSetElement>("settings");
const envSettings = $<HTMLFieldSetElement>("envSettings");
const runSettings = $<HTMLFieldSetElement>("runSettings");

const radio = (name: string): string => document.querySelector<HTMLInputElement>(`input[name=${name}]:checked`)!.value;
const kind = (): CreatureKind => ARENA_KIND;
const source = (): Source => radio("source") as Source;
const input = (id: string): HTMLInputElement => $<HTMLInputElement>(id);

const worldConfig = (k: CreatureKind) => layoutConfig(KINDS[k].world);

// ---- creature

const designForm = buildForm($("designForm"), DESIGN_FORM);
const runForm = buildForm($("runForm"), RUN_FORM);
const fillDesign = (plan: BodyPlan): void => designForm.fill(planDesign(plan));

// The creature to start from, or the reason there is none.
const DESIGN_SEED = (Math.random() * 2 ** 31) | 0;

function resolveStart(): { learner: Learner; from: string } | string {
  const k = kind();
  const world = KINDS[k].world;
  const src = source();
  if (src === "design") {
    const plan = designPlan(designForm.read());
    const rng = createRng(DESIGN_SEED); // one random brain per page load, so the preview holds still while sliders move and Start trains it
    return { learner: { plan, genome: randomGenome(layerSizes(worldConfig(k), plan), rng) }, from: "designed" };
  }
  if (src === "founders") {
    const f = founders[Number(input("liveFounder").value)];
    if (!f) return "The founders are not available.";
    return { learner: { plan: f.plan, genome: Float32Array.from(f.genome) }, from: `founder ${f.name}` };
  }
  if (src === "pool") {
    const entry = pool[Number(input("poolEntry").value)];
    return entry ? { learner: poolLearner({ world }, entry), from: `pool #${Number(input("poolEntry").value) + 1}` } : "The seed pool is not available.";
  }
  const file = src === "import" ? imported : favourites[Number(input("saved").value)];
  if (!file) return src === "import" ? "Choose a creature file." : "No creature saved in this browser yet.";
  const rejected = kindRejection(file.kind);
  if (rejected) return rejected;
  return { learner: fileLearner(file), from: src === "import" ? `file ${file.name}` : `saved ${file.name}` };
}

function showStart(): void {
  const k = kind();
  $("kindDesc").textContent = KINDS[k].label;
  for (const s of ["founders", "pool", "import", "saved"]) $(`src${s[0]!.toUpperCase()}${s.slice(1)}`).hidden = source() !== s;
  $("designForm").hidden = source() !== "design";
  const r = resolveStart();
  const note = $("startNote");
  const desc = $("planDesc");
  if (typeof r === "string") {
    note.textContent = r;
    desc.textContent = "";
    preview = null;
  } else {
    note.textContent = selectedEnvs().length === 0 ? "Pick at least one environment." : "";
    const plan = r.learner.plan;
    preview = r.learner;
    desc.textContent = `${planSummary(plan)}. Upkeep ${f1(planUpkeep(plan, worldConfig(k)))}\u00a0energy/s: a bigger body and brain cost more to keep alive.`;
  }
  updateStartButton();
  drawPreview();
}

// The creature preview shows the plan about to start, only while no run is on screen: the creature is carried through a small room
// and its rays and brain update live. The loop runs only while the card is on screen and the tab is visible.
let preview: Learner | null = null;
let previewScene: PreviewScene | null = null;
let previewShown: Learner | null = null; // the learner previewScene's creature was built from
let previewKind: CreatureKind | null = null;
let previewRaf = 0;
let previewLast = 0;
let previewOnScreen = true;
const previewBrainView = new BrainView($<HTMLCanvasElement>("previewBrain"));
const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
const PREVIEW_FRAME_MS = 33; // about 30 fps
const BRAIN_EVERY = 2; // the network view is the costly part of a preview frame and its pulses are slow, so it redraws every 2nd frame
let previewFrames = 0;

function paintPreview(withBrain = true): void {
  const scene = previewScene;
  if (!scene) return;
  const paint = (id: string, draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void): void => {
    const canvas = $<HTMLCanvasElement>(id);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w <= 0 || h <= 0) return;
    const dpr = fitCanvas(canvas);
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw(ctx, w, h);
  };
  paint("previewView", (ctx, w, h) => drawCreaturePreview(ctx, scene, w, h));
  if (!withBrain) return;
  const box = $<HTMLCanvasElement>("previewBrain");
  previewBrainView.zoom = Math.min(2.2, Math.max(0.6, Math.min(box.clientWidth / 340, box.clientHeight / 250))); // the network follows the size of its box
  previewBrainView.draw(scene.creature.brain, true, scene.layout);
}

function previewTick(now: number): void {
  previewRaf = 0;
  if (!previewRunning()) return;
  if (now - previewLast >= PREVIEW_FRAME_MS) {
    previewScene?.step(Math.min(0.1, (now - (previewLast || now - PREVIEW_FRAME_MS)) / 1000));
    previewLast = now;
    paintPreview(previewFrames++ % BRAIN_EVERY === 0);
  }
  previewRaf = requestAnimationFrame(previewTick);
}

const previewRunning = (): boolean => !$("previewCard").hidden && previewOnScreen && !document.hidden && !reducedMotion?.matches;
function previewKick(): void {
  if (previewRaf || !previewRunning()) return;
  previewLast = 0;
  previewRaf = requestAnimationFrame(previewTick);
}
new IntersectionObserver((entries) => {
  previewOnScreen = entries[entries.length - 1]?.isIntersecting ?? true;
  previewKick();
}).observe($("previewCard"));
document.addEventListener("visibilitychange", previewKick);
reducedMotion?.addEventListener?.("change", () => drawPreview());

function drawPreview(): void {
  const card = $("previewCard");
  card.hidden = run !== null || preview === null;
  if (card.hidden || !preview) return;
  const { plan, genome } = preview;
  renderEnergy($("energyCard"), energyBudget(plan, worldConfig(kind())));
  const k = kind();
  if (!previewScene || previewKind !== k) {
    previewScene = new PreviewScene(worldConfig(k), plan, genome);
    previewKind = k;
    previewShown = preview;
    if (reducedMotion?.matches) previewScene.step(3); // a still frame with something in sight
  } else if (previewShown !== preview) {
    previewScene.setCreature(plan, genome); // the room and the creature's place on its path stay
    previewShown = preview;
  }
  paintPreview();
  previewKick();
  const deg = Math.round((plan.raySpread * 180) / Math.PI);
  $("previewStats").textContent = `${plan.rayCount} ray${plan.rayCount === 1 ? "" : "s"} over ${deg}°, ${Math.round(plan.rayLength)} units far (dashed ring). A ray turns green on food, purple on poison, yellow on a wall.`;
  $("previewBrainText").textContent = `Live: what the rays see (left), ${plan.hiddenLayers.length === 1 ? `${plan.hiddenLayers[0]} neurons` : `${plan.hiddenLayers.length} layers of neurons`} (middle), turn and thrust, its push forward (right).`;
}
window.addEventListener("resize", drawPreview);

function fillPoolEntries(): void {
  const sel = $<HTMLSelectElement>("poolEntry");
  sel.replaceChildren(...pool.map((p, i) => new Option(`#${i + 1} · ${p.plan.rayCount} rays, hidden ${p.plan.hiddenLayers.join("+")} · fitness ${p.fitness.toFixed(0)}`, String(i))));
  if (pool.length) sel.value = String(bestFounder(pool)); // the strongest founder shows learning soonest
  showStart();
}

function fillLiveFounders(): void {
  const sel = $<HTMLSelectElement>("liveFounder");
  sel.replaceChildren(...founders.map((f, i) => new Option(`${f.name} · ${f.plan.rayCount} rays, hidden ${f.plan.hiddenLayers.join("+")}`, String(i)))); // Option text, never HTML
  showFounderBlurb();
}

function showFounderBlurb(): void {
  $("founderBlurb").textContent = founders[Number(input("liveFounder").value)]?.blurb ?? "";
  showStart();
}

function fillSaved(): void {
  const sel = $<HTMLSelectElement>("saved");
  const kept = favourites[sel.selectedIndex]; // the pick survives a refill from another tab
  favourites = loadFavourites();
  sel.replaceChildren(...favourites.map((f, i) => new Option(`${f.name} (${f.kind})`, String(i)))); // Option text, never HTML
  const at = kept ? favourites.findIndex((f) => f.name === kept.name && f.kind === kept.kind) : -1;
  if (at >= 0) sel.selectedIndex = at;
  showStart();
}

async function importFile(): Promise<void> {
  const file = input("importFile").files?.[0];
  const msg = $("importMsg");
  imported = null;
  msg.className = "msg";
  if (!file) {
    msg.textContent = "";
  } else if (file.size > MAX_FILE_BYTES) {
    msg.className = "msg error";
    msg.textContent = "file too large";
  } else {
    const parsed = parseCreatureFile(await file.text());
    const bad = typeof parsed === "string" ? parsed : kindRejection(parsed.kind);
    if (bad || typeof parsed === "string") {
      msg.className = "msg error";
      msg.textContent = bad ?? "";
    } else {
      imported = parsed;
      msg.textContent = parsed.name;
    }
  }
  showStart();
}

// ---- environments

const allEnvs = (): EnvSpec[] => envsForKind([...ENVS, ...customs], kind());

function pick(next: Set<string>): void {
  if (state === "running") return; // the gallery is locked while training; pause to change
  picked = next;
  gallery.sync(picked);
  showStart();
  showTiles();
}

const gallery = new EnvGallery($("gallery"), {
  toggle: (id) => pick(toggleEnv(picked, id)),
  setMany: (ids, on) => pick(setEnvs(picked, ids, on)),
  mix: () => pick(mixPick(RECOMMENDED_MIX, allEnvs())),
  remove: (id) => {
    const at = customs.findIndex((e) => e.id === id);
    if (state === "running" || at < 0) return;
    customs.splice(at, 1);
    picked.delete(id);
    showEnvs();
    showStart();
    showTiles();
  },
});

// Clips are recorded by a worker, once per env id, as soon as the page loads and whenever a custom env is added.
const previewWorker = new Worker(new URL("./worker/envPreviewWorker.ts", import.meta.url), { type: "module" });
const requested = new Set<string>();
const clips = new Map<string, Recording>(); // the gallery's sample clip per env id
previewWorker.onmessage = (ev: MessageEvent<PreviewOut>) => {
  if (ev.data.type === "clip") {
    clips.set(ev.data.id, ev.data.rec);
    gallery.setClip(ev.data.id, ev.data.rec);
    if (!run) showTiles();
  }
  else console.warn("env preview failed", ev.data.id, ev.data.message);
};
function requestClips(envs: readonly EnvSpec[]): void {
  const fresh = envs.filter((e) => !requested.has(e.id));
  for (const e of fresh) requested.add(e.id);
  if (fresh.length) previewWorker.postMessage({ type: "record", envs: fresh, poolUrl: POOL_URL, libraryUrl: LIBRARY_URL, foundersUrl: FOUNDERS_URL } satisfies PreviewIn);
}

function showEnvs(): void {
  const list = allEnvs();
  if (!seeded) {
    seeded = true;
    picked.add((list.find((e) => e.id === DEFAULT_ENV) ?? list[0])?.id ?? "");
  }
  gallery.setEnvs(list, picked);
  requestClips(list);
  updateStartButton();
}

// The gallery sits in the sidebar and stays in view; it is locked while training (pause to change) and its clips rest then.
function showGallery(): void {
  $("gallery").classList.toggle("locked", state === "running");
  gallery.play(state !== "running");
}

// ---- tiles: one per env in use (the chosen ones before a run, the running ones during it), paged when there are many

const IDLE_NOTE = "Design or pick a creature, choose environments, then press Start.";
let page = 0;
const tilesWrap = document.querySelector<HTMLElement>(".tiles-wrap")!;

// Before a run the tiles play the gallery's clips of the chosen envs, so the grid always shows what will train.
function previewShow(): Show {
  const envs = selectedEnvs().filter((e) => clips.has(e.id));
  return { iter: 0, genome: new Float32Array(0), recordings: envs.map((e) => clips.get(e.id)!), names: envs.map((e) => e.name), notes: envs.map((e) => e.description), envCount: Math.max(1, envs.length), preview: true };
}

function showTiles(): void {
  if (!run) grid.replace(previewShow(), performance.now());
  layoutTiles();
}

function layoutTiles(): void {
  const s = grid.current;
  const total = s?.recordings.length ?? 0;
  const order = s ? displayOrder(total, s.envCount) : [];
  const pg = pageOf(order.length, page);
  page = pg.page;
  grid.setSlots(order.slice(pg.from, pg.to));
  tilesBox.style.setProperty("--cols", String(gridColumns(pg.to - pg.from, tilesWrap.clientWidth)));
  $("pager").hidden = pg.pages <= 1;
  $("pageInfo").textContent = `${pg.from + 1}–${pg.to} of ${total}`;
  $<HTMLButtonElement>("pagePrev").disabled = pg.page === 0;
  $<HTMLButtonElement>("pageNext").disabled = pg.page >= pg.pages - 1;
  const chosen = selectedEnvs().length;
  const envs = run ? (run.nextEnvs ?? run.envs) : selectedEnvs();
  const parts: string[] = [];
  if (!run) {
    $("replaysTitle").textContent = "Chosen environments";
    parts.push(chosen === 0 ? "none chosen yet" : `${chosen} chosen${total < chosen ? `, ${chosen - total} clip${chosen - total === 1 ? "" : "s"} loading` : ""}`);
  } else {
    $("replaysTitle").textContent = run.method === "backprop" ? "Current policy" : "Best candidate";
    parts.push(`${run.envs.length} environment${run.envs.length === 1 ? "" : "s"}${total > run.envs.length ? `, ${Math.round(total / run.envs.length)} layouts each` : ""}`);
    const hidden = unshownEnvs(run.envs.length);
    if (hidden > 0) parts.push(`${hidden} more train without a replay`);
    if (state === "paused" && envs.map((e) => e.id).join() !== selectedEnvs().map((e) => e.id).join()) parts.push(`${chosen} chosen, applies on Resume`);
  }
  $("tilesInfo").textContent = parts.join(" · ");
  const note = $("note");
  if (!run && note.textContent === IDLE_NOTE) note.hidden = total > 0;
}

new ResizeObserver(() => layoutTiles()).observe(tilesWrap);

const selectedEnvs = (): EnvSpec[] => allEnvs().filter((e) => picked.has(e.id));

function addRivalRow(r: Rivals = { species: 0, count: 2, source: "random" }): void {
  const hunt = KINDS[kind()].world === "hunt";
  const row = document.createElement("div");
  row.className = "rival";
  const sp = document.createElement("select");
  sp.ariaLabel = "Rival species";
  sp.append(new Option("prey", "0"));
  if (hunt) sp.append(new Option("predators", "1"));
  sp.value = String(r.species);
  const count = document.createElement("input");
  count.type = "number";
  count.min = "0";
  count.max = "30";
  count.value = String(r.count);
  count.ariaLabel = "Rival count";
  const src = document.createElement("select");
  src.ariaLabel = "Rival brains";
  // Only creatures trained as this world's foragers fit a forager rival slot (same input layout and species).
  const { world, role } = KINDS[kind()];
  src.append(
    new Option("random brains", "random"),
    new Option("seed pool", "pool"),
    new Option("copies of itself", "self"),
    ...ENVS.filter((e) => libraryFits(e.id, world, role)).map((e) => new Option(`trained in ${e.name}`, `library:${e.id}`)),
  );
  src.value = r.source;
  const del = document.createElement("button");
  del.type = "button";
  del.className = "env-del";
  del.textContent = "×";
  del.title = "Remove";
  del.addEventListener("click", () => row.remove());
  row.append(sp, count, src, del);
  $("rivals").append(row);
}

function customForm() {
  const val = (id: string): number => Number(input(id).value);
  const opt = (id: string): number | null => (input(id).value.trim() === "" ? null : Number(input(id).value));
  const rivals: Rivals[] = [...$("rivals").children].map((row) => {
    const [sp, count, src] = row.querySelectorAll<HTMLInputElement | HTMLSelectElement>("select, input");
    return { species: Number(sp!.value), count: Number(count!.value), source: src!.value as Rivals["source"] };
  });
  return {
    name: input("cName").value,
    width: val("cWidth"),
    height: val("cHeight"),
    food: val("cFood"),
    poison: val("cPoison"),
    regrow: val("cRegrow"),
    seconds: val("cSeconds"),
    rivals,
    reward: { food: opt("rFood"), kill: opt("rKill"), survive: opt("rSurvive"), energy: opt("rEnergy") },
  };
}

function checkCustom(): EnvSpec | string {
  return customEnv(customForm(), `custom-${customCount + 1}`, kind());
}

function showCustom(): void {
  const r = checkCustom();
  $("customMsg").textContent = typeof r === "string" ? r : "";
  $<HTMLButtonElement>("addCustom").disabled = typeof r === "string";
}

function addCustom(): void {
  const r = checkCustom();
  if (typeof r === "string") return;
  customCount++;
  customs.push(r);
  picked = new Set(picked).add(r.id);
  showEnvs();
  showStart();
}

// ---- running

// The plan above the stage: what each step holds now.
const SOURCE_NAME: Record<Source, string> = { design: "Your design", founders: "Live founder", pool: "Seed pool", import: "Imported", saved: "Saved" };
function showSteps(): void {
  const plan = preview?.plan;
  const neurons = plan ? plan.hiddenLayers.reduce((a, b) => a + b, 0) : 0;
  $("stepCreature").textContent = plan ? `${SOURCE_NAME[source()]} · ${plan.rayCount} rays · ${neurons} neurons` : "Choose one";
  const envs = selectedEnvs();
  $("stepEnvs").textContent = envs.length === 0 ? "Choose at least one" : envs.length === 1 ? envs[0]!.name : `${envs.length} chosen`;
  const { method, iterations } = runForm.read();
  $("stepRun").textContent = `${iterations.toLocaleString("en-US")} ${method === "backprop" ? "updates" : "iterations"}`;
}

function updateStartButton(): void {
  showSteps();
  const n = selectedEnvs().length;
  $("envSummary").textContent = summaryLine(n);
  $("envSummary").classList.toggle("warn", n === 0);
  $("tabEnvCount").textContent = String(n);
  const blocked = typeof resolveStart() === "string" || selectedEnvs().length === 0;
  startBtn.disabled = state !== "idle" || blocked;
  if (state === "paused") pauseBtn.disabled = selectedEnvs().length === 0; // Resume needs an env
  $("legendRival").hidden = !(run?.envs ?? selectedEnvs()).some((e) => e.rivals.some((r) => r.count > 0));
}

function setState(s: RunState): void {
  state = s;
  const focused = document.activeElement;
  pauseBtn.disabled = s === "idle";
  resetBtn.disabled = run === null;
  pauseBtn.textContent = s === "paused" ? "Resume" : "Pause";
  settings.disabled = runSettings.disabled = s !== "idle";
  envSettings.disabled = s === "running"; // envs can change while paused, and apply on Resume
  grid.paused = s === "paused";
  const phase = phaseOf(s, run !== null);
  $("phase").textContent = PHASE_TEXT[phase];
  $("phase").dataset.state = phase;
  $("rlPage").dataset.run = phase; // the plan before a run, its progress after the start (arena.css)
  $("setup").classList.toggle("locked", s !== "idle");
  tilesBox.dataset.phase = phase;
  syncMaxNote();
  showGallery();
  updateStartButton();
  handFocusOn(focused, [startBtn], pauseBtn);
  handFocusOn(focused, [pauseBtn, resetBtn], startBtn);
  layoutTiles();
}

function send(msg: RlInMessage): void {
  worker?.postMessage(msg);
}

function begin(): void {
  const start = resolveStart();
  const envs = selectedEnvs();
  if (typeof start === "string" || envs.length === 0) return;
  const cfg = runForm.read();
  const layouts = layoutsPerEnv(cfg.tiles, envs.length);
  const options = startOptions(cfg, DECAY, trainedStart(source()) ? TRAINED_START_WARMUP : 0);
  const seed = Math.floor(Math.random() * 0x7fffffff);
  run = { kind: kind(), method: cfg.method, envs, plan: { ...start.learner.plan, hiddenLayers: start.learner.plan.hiddenLayers.slice() }, from: start.from, iterations: options.iterations, its: [], poisonCost: options.poisonCost ?? null, startHeld: null, startPerEnv: null, latest: null, nextEnvs: null };
  worker?.terminate();
  worker = new Worker(new URL("./worker/rlWorker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (ev: MessageEvent<RlOutMessage>) => onMessage(ev.data);
  worker.onerror = (ev) => {
    console.error("RL Arena worker error", ev.error ?? ev);
    if (ev.message) return fail(ev.message);
    const failed = worker;
    void siteUpdated().then((updated) => {
      if (worker === failed) fail(updated ? "the site was updated while this page was open. Reload the page to train again." : "the training worker crashed (details in the browser console)"); // not a run started meanwhile
    });
  };
  zoom.close();
  grid.clear();
  page = 0;
  brainReplay.reset();
  send({ type: "start", envs, learner: serialiseLearner(start.learner), method: cfg.method, options, tiles: layouts, tilesPerEnv: true, held: ARENA_HELD_SEEDS, seed, poolUrl: POOL_URL, libraryUrl: LIBRARY_URL, foundersUrl: FOUNDERS_URL, gentle: $<HTMLInputElement>("gentle").checked, playback: grid.speed > 0 });
  $("note").textContent = "Starting…";
  $("note").hidden = false;
  setState("running");
  drawPreview();
  render();
}

function fail(message: string): void {
  worker?.terminate();
  worker = null;
  $("note").textContent = `Training stopped: ${message}`;
  $("note").hidden = false;
  setState("idle");
}

function onMessage(m: RlOutMessage): void {
  if (!run) return;
  if (m.type === "ready") {
    run.startHeld = m.held;
    run.startPerEnv = m.perEnv;
  } else if (m.type === "rebased") {
    // The envs changed: held-out values now refer to the new set, so its start is the reference from here on, and the
    // re-measured value is the latest held-out point (so the stats and table never compare across env sets).
    run.envs = run.nextEnvs ?? run.envs;
    run.nextEnvs = null;
    run.startHeld = m.held;
    run.startPerEnv = m.perEnv;
    run.latest = { iter: m.iter, learner: m.learner };
    const last = run.its[run.its.length - 1];
    run.its.push({ iter: m.iter, train: last?.train ?? m.held, best: last?.best ?? m.held, held: m.held, perEnv: m.perEnv, seconds: last?.seconds ?? 0 });
  } else if (m.type === "iteration") {
    run.its.push(m.it);
    if (grid.speed === 0) $("note").hidden = true; // Max: no show arrives to clear "Starting…"
  }
  else if (m.type === "learner") run.latest = { iter: m.iter, learner: m.learner };
  else if (m.type === "show") {
    grid.show({ iter: m.iter, genome: m.genome, recordings: m.recordings, names: m.recordings.map((_, k) => run!.envs[k % run!.envs.length]!.name), envCount: run.envs.length, policy: run.method === "backprop" }, performance.now());
    $("note").hidden = true;
    layoutTiles();
  } else if (m.type === "note") $("startNote").textContent = m.message;
  else if (m.type === "done") setState("idle");
  else if (m.type === "error") return fail(m.message);
  render();
}

function reset(): void {
  worker?.terminate();
  worker = null;
  run = null;
  zoom.close();
  grid.clear();
  brainReplay.reset();
  $("note").textContent = IDLE_NOTE;
  $("note").hidden = false;
  page = 0;
  setState("idle");
  drawPreview();
  showTiles();
  render();
}

const EMPTY = "—"; // a stat before training has a value
const fixed = (v: number | null | undefined): string => (v === null || v === undefined ? EMPTY : v.toFixed(1));
function lastHeld(r: Run): RlIteration | undefined {
  for (let i = r.its.length - 1; i >= 0; i--) if (r.its[i]!.held !== null) return r.its[i];
  return undefined;
}

function render(): void {
  syncMaxNote();
  const r = run;
  const last = r?.its[r.its.length - 1];
  $("iterNow").textContent = String(last?.iter ?? 0);
  $("iterTotal").textContent = r ? String(r.iterations) : String(runForm.read().iterations);
  $("iterFill").style.width = r && r.iterations > 0 ? `${Math.min(100, ((last?.iter ?? 0) / r.iterations) * 100)}%` : "0%";
  const heldIt = r ? lastHeld(r) : undefined;
  const heldNow = heldIt?.held ?? r?.startHeld ?? null;
  const held = $("statHeld");
  held.textContent = fixed(heldNow);
  if (heldNow !== null && r?.startHeld != null) {
    const c = change(heldNow, r.startHeld);
    held.append(Object.assign(document.createElement("span"), { className: `delta ${c.dir}`, textContent: c.text }));
  }
  $("statStart").textContent = fixed(r?.startHeld);
  $("statGain").textContent = r && heldIt ? ` · ${iterText(heldIt.iter, r.method)}` : "";
  $("statBest").textContent = fixed(last?.best);
  const backprop = (r?.method ?? runForm.read().method) === "backprop";
  $("statBestLabel").textContent = backprop ? "Best episode (luck)" : "Best try (luck)";
  $("graphCard").hidden = !r;
  const tip = (backprop ? "Reward of the best training episode in the latest update." : "Reward of the best try on its training episodes in the latest iteration.") + " Mostly luck: on held-out worlds it scores about like the current brain.";
  $("statBestTip").dataset.tip = tip;
  $("statBestTip").ariaLabel = tip;
  $("statTrain").textContent = fixed(last?.train);
  $("statTime").textContent = last ? durationText(last.seconds) : EMPTY;
  for (const dd of document.querySelectorAll<HTMLElement>(".kpis dd, #statHeld")) dd.classList.toggle("empty", dd.textContent === EMPTY);
  graph.setData(r?.its ?? [], r?.startHeld ?? null);
  renderTable(r, heldIt);
  grid.setBadges(badges(r, heldIt));
  const canSave = !!r?.latest;
  $<HTMLButtonElement>("saveFile").disabled = !canSave;
  $<HTMLButtonElement>("saveBrowser").disabled = !canSave;
}

// "at iteration 40" for the latest held-out check.
const iterText = (iter: number, method: TrainMethod): string => `checked at ${method === "backprop" ? "update" : "iteration"} ${iter}`;

// The held-out change since the start per env, for the tile badges; none before the first check after a start or rebase.
function badges(r: Run | null, heldIt: RlIteration | undefined): (Badge | null)[] {
  if (!r?.startPerEnv || !heldIt?.perEnv || heldIt.perEnv.length !== r.envs.length) return [];
  return r.envs.map((_, k) => change(heldIt.perEnv![k]!, r.startPerEnv![k]!));
}

function renderTable(r: Run | null, heldIt: RlIteration | undefined): void {
  const box = $<HTMLDetailsElement>("perEnv");
  const body = $("envTable").querySelector("tbody")!;
  box.hidden = !r?.startPerEnv || r.envs.length < 2;
  body.replaceChildren();
  if (box.hidden || !r) return;
  r.envs.forEach((e, k) => {
    const row = body.insertRow();
    const start = r.startPerEnv![k]!;
    const now = heldIt?.perEnv?.[k] ?? start;
    const c = change(now, start);
    row.insertCell().textContent = e.name;
    row.insertCell().textContent = start.toFixed(1);
    row.insertCell().textContent = now.toFixed(1);
    const cell = row.insertCell();
    cell.textContent = c.text;
    cell.className = c.dir;
  });
}

// ---- saving

function currentFile(): CreatureFile | null {
  if (!run?.latest) return null;
  const heldIt = lastHeld(run);
  const learner: Learner = { plan: run.latest.learner.plan, genome: Float32Array.from(run.latest.learner.genome) };
  const training = trainingRecord({ envs: run.envs.map((e) => e.id), iterations: run.latest.iter, from: run.from, heldStart: run.startHeld, heldEnd: heldIt?.held ?? null, poisonCost: run.poisonCost }, new Date().toISOString().slice(0, 10));
  return creatureFile(run.kind, input("saveName").value, learner, training);
}

function saveFile(): void {
  const f = currentFile();
  if (!f) return;
  downloadJson(`${f.name.replace(/[^a-z0-9-]+/gi, "-").toLowerCase() || "creature"}.json`, f);
  $("saveMsg").textContent = `Saved ${f.name} at iteration ${f.training.iterations}.`;
}

function saveBrowser(): void {
  const f = currentFile();
  if (!f) return;
  const ok = addFavourite(f);
  $("saveMsg").textContent = ok ? `Kept ${f.name} in this browser (up to 20).` : "This browser would not store it. Use Save creature instead.";
  fillSaved();
}

// ---- frame loop

function draw(now: number): void {
  const shown = grid.draw(now);
  const on = input("brainOn").checked;
  if (on && shown && run && grid.current && !grid.current.preview) {
    brainReplay.setGenome(run.envs[0]!, run.plan, grid.current.genome);
    brainReplay.draw(shown.rec, shown.frame);
  }
  requestAnimationFrame(draw);
}

// ---- wiring

pauseBtn.addEventListener("click", () => {
  if (state === "running") {
    send({ type: "pause" });
    setState("paused");
  } else if (state === "paused") {
    const envs = selectedEnvs();
    if (!envs.length) return;
    if (run && envs.map((e) => e.id).join() !== (run.nextEnvs ?? run.envs).map((e) => e.id).join()) {
      run.nextEnvs = envs;
      send({ type: "envs", envs });
    }
    send({ type: "resume" });
    setState("running");
  }
});
startBtn.addEventListener("click", begin);
resetBtn.addEventListener("click", reset);
$("saveFile").addEventListener("click", saveFile);
$("saveBrowser").addEventListener("click", saveBrowser);
$("unsave").addEventListener("click", () => {
  const f = favourites[Number(input("saved").value)];
  if (f) removeFavourite(f);
  fillSaved();
});
window.addEventListener("storage", (e) => {
  if (e.key === FAVOURITES_KEY) fillSaved();
});
$("importFile").addEventListener("change", () => void importFile());
$("poolEntry").addEventListener("change", showStart);
$("liveFounder").addEventListener("change", showFounderBlurb);
$("saved").addEventListener("change", showStart);
designForm.init($<HTMLFormElement>("setup"), showStart);
runForm.init($<HTMLFormElement>("setup"), () => {
  render();
  showSteps();
});
document.querySelectorAll<HTMLInputElement>("input[name=source]").forEach((el) => el.addEventListener("change", showStart));
// A trained start gets the low backprop rate. Only a switch between design and a trained source sets it, so a rate typed in stays.
let trainedRate = false;
function syncBpLr(): void {
  if (trainedStart(source()) === trainedRate) return;
  trainedRate = !trainedRate;
  runForm.fill({ ...runForm.read(), bpLr: trainedRate ? TRAINED_BP_LR : DEFAULT_RUN.bpLr });
}
document.querySelectorAll<HTMLInputElement>("input[name=source]").forEach((el) => el.addEventListener("change", syncBpLr));
$("customBox").addEventListener("input", showCustom);
$("customBox").addEventListener("change", showCustom);
$("addRival").addEventListener("click", () => {
  if ($("rivals").children.length < 4) addRivalRow();
  showCustom();
});
$("addCustom").addEventListener("click", addCustom);
$("brainOn").addEventListener("change", () => {
  $("brainCard").hidden = !input("brainOn").checked;
  brainReplay.reset();
});
const speedRadios = document.querySelectorAll<HTMLInputElement>("input[name=speed]");
// The Max note shares the tiles' overlay spot with the idle and starting note, so it shows only once that note is gone.
function syncMaxNote(): void {
  $("maxNote").hidden = grid.speed !== 0 || !$("note").hidden;
}
function applySpeed(v: number, wasMax: boolean): void {
  grid.speed = v;
  const max = v === 0;
  syncMaxNote();
  tilesBox.classList.toggle("dim", max);
  if (max !== wasMax && state !== "idle") send({ type: "playback", on: !max }); // leaving Max also asks for a show at once
}
const speed = loadSpeed();
applySpeed(speed, false);
speedRadios.forEach((el) => {
  el.checked = Number(el.value) === speed;
  el.addEventListener("change", () => {
    applySpeed(Number(el.value), grid.speed === 0);
    saveSpeed(grid.speed);
  });
});
grid.onOpen = (k) => zoom.open(k);
const turnPage = (d: number): void => {
  page += d;
  layoutTiles();
};
$("pagePrev").addEventListener("click", () => turnPage(-1));
$("pageNext").addEventListener("click", () => turnPage(1));
grid.onFinished = () => {
  if (state !== "idle" && grid.speed > 0) send({ type: "show" }); // the tiles played to the end: ask for the next best candidate
};

// Sidebar tabs: one settings group at a time, so the laptop height holds it without a long scroll.
const dock = initDock($("rlPage"));
dock.show("settings");
document.querySelectorAll<HTMLButtonElement>(".step").forEach((b) => b.addEventListener("click", () => {
  dock.show(b.dataset.step!);
  const panel = document.querySelector<HTMLElement>("#rlPage .panel")!;
  if (panel.getBoundingClientRect().top > innerHeight / 2) panel.scrollIntoView({ block: "start" }); // on a phone the panel is below the stage
}));

// Page sections: RL training, and Self-play, which loads on first use so the training page starts as before.
const modes = document.querySelectorAll<HTMLButtonElement>(".mode-tabs [data-mode]");
let selfPlay: Promise<{ show(): void }> | undefined;
function showMode(id: string): void {
  for (const t of modes) {
    const on = t.dataset.mode === id;
    t.setAttribute("aria-selected", String(on));
    $(t.dataset.mode!).hidden = !on;
  }
  if (id !== "spPage") return;
  if (selfPlay) {
    void selfPlay.then((s) => s.show(), () => {}); // a failed load reports itself below
    return;
  }
  const loading = import("./ui/selfplayTab.ts").then((m) => m.initSelfPlayTab({ pool: POOL_URL, founders: FOUNDERS_URL, library: LIBRARY_URL }, fillSaved));
  selfPlay = loading;
  loading.catch((e: unknown) => { // not cached, so opening the section again retries
    if (selfPlay === loading) selfPlay = undefined;
    console.error("Self-play did not load", e);
    void siteUpdated().then((updated) => {
      $("spNote").textContent = updated ? "The site was updated while this page was open. Reload the page to use Self-play." : "Self-play did not load. Check the connection and open Self-play again.";
    });
  });
}
modes.forEach((t) => t.addEventListener("click", () => showMode(t.dataset.mode!)));

initTooltips($("tooltip"));
initPopovers();
initLockedPeek();
bindGentle($<HTMLInputElement>("gentle"), (on) => send({ type: "gentle", on }));
designForm.fill(DEFAULT_DESIGN);
runForm.fill(DEFAULT_RUN);
syncBpLr(); // the browser may have restored a trained source
fillSaved();
showEnvs();
showCustom();
render();
setState("idle");
showTiles();
requestAnimationFrame(draw);
void fetch(FOUNDERS_URL)
  .then((r) => (r.ok ? r.json() : null))
  .then((data) => (founders = parseFounders(data)))
  .catch(() => (founders = []))
  .then(fillLiveFounders);
void loadPool(POOL_URL).then((p) => {
  pool = p ?? [];
  fillPoolEntries();
});
