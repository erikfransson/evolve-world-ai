import { loadPool } from "../sim/seedPool.ts";
import type { PoolEntry } from "../sim/seedPool.ts";
import { parseFounders } from "../live/founders.ts";
import type { Founder } from "../live/founders.ts";
import { BLANK_ENV, TRAINED_START_WARMUP, poolLearner } from "../sim/rl/env.ts";
import { trainedStart } from "./arenaForm.ts";
import type { Learner } from "../sim/rl/env.ts";
import { MAX_FILE_BYTES, creatureFile, fileLearner, parseCreatureFile } from "../sim/rl/creatureFile.ts";
import type { CreatureFile } from "../sim/rl/creatureFile.ts";
import { serialiseLearner } from "../sim/rl/library.ts";
import type { Regime } from "../sim/rl/selfplayWorlds.ts";
import { planUpkeep } from "../sim/sensors.ts";
import { ALL_REGIMES, configFor, draw } from "../sim/rl/selfplayWorlds.ts";
import { SELFPLAY_PRESETS, HELD_SEEDS_DEFAULT } from "../worker/selfPlayProtocol.ts";
import type { SelfPlayIn, SelfPlayOut } from "../worker/selfPlayProtocol.ts";
import { DEFAULT_REGIMES, DEFAULT_SELFPLAY, DEFAULT_START_FOUNDER, PREDATION_KILL, REGIME_TEXT, SELFPLAY_FORM, matchPreset, presetConfig, presetFor, settingsOf } from "./selfplayForm.ts";
import { Chart } from "./selfplayChart.ts";
import { PATCH_ENVS, applyOut, curves, emptyView, envBars, heldChange, opponentMix, settled, sightHint, worldMix } from "./selfplayState.ts";
import type { SelfPlayStatus, SelfPlayView } from "./selfplayState.ts";
import { ARENA_KIND, bestFounder, kindRejection, planSummary } from "./arenaPick.ts";
import { addFavourite, loadFavourites, removeFavourite } from "./arenaStore.ts";
import { f1 } from "./energyCard.ts";
import { downloadJson } from "./download.ts";
import { bindGentle } from "./gentle.ts";
import { $, durationText } from "./page.ts";
import { handFocusOn } from "./runSession.ts";
import { buildForm } from "./settingsForm.ts";
import { PHASE_TEXT, phaseOf } from "./arenaLayout.ts";
import { siteUpdated } from "./staleSite.ts";

// The Arena's Self-play tab (T11): pick a creature and world types, run self-play in a worker, watch the training curves beside the
// held-out check against the Live founders, and save the best creature by that check.

export interface SelfPlayUrls {
  pool: string;
  founders: string;
  library: string;
}

const EMPTY = "—";
const input = (id: string): HTMLInputElement => $<HTMLInputElement>(id);
const radio = (name: string): string => document.querySelector<HTMLInputElement>(`input[name=${name}]:checked`)?.value ?? "";

export function initSelfPlayTab(urls: SelfPlayUrls, onSaved: () => void): { show(): void } {
  let status: SelfPlayStatus = "idle";
  let view = emptyView();
  let worker: Worker | null = null;
  let founders: Founder[] = [];
  let pool: PoolEntry[] = [];
  let favourites: CreatureFile[] = [];
  let imported: CreatureFile | null = null;
  let regimes = new Set<Regime>(DEFAULT_REGIMES);
  let run: { from: string; regimes: Regime[]; rounds: number } | null = null;
  const form = buildForm($("spForm"), SELFPLAY_FORM);
  const charts = { share: new Chart($<HTMLCanvasElement>("spChartShare")), food: new Chart($<HTMLCanvasElement>("spChartFood")), poison: new Chart($<HTMLCanvasElement>("spChartPoison")), kills: new Chart($<HTMLCanvasElement>("spChartKills")) };

  // ---- creature

  const source = (): string => radio("spSource");
  function resolveStart(): { learner: Learner; from: string } | string {
    const src = source();
    if (src === "founders") {
      const f = founders[Number(input("spFounder").value)];
      return f ? { learner: { plan: f.plan, genome: Float32Array.from(f.genome) }, from: `founder ${f.name}` } : "The founders are not available.";
    }
    if (src === "pool") {
      const entry = pool[Number(input("spPoolEntry").value)];
      return entry ? { learner: poolLearner(BLANK_ENV, entry), from: `pool #${Number(input("spPoolEntry").value) + 1}` } : "The seed pool is not available.";
    }
    const file = src === "import" ? imported : favourites[Number(input("spSaved").value)];
    if (!file) return src === "import" ? "Choose a creature file." : "No creature saved in this browser yet.";
    const rejected = kindRejection(file.kind);
    if (rejected) return rejected;
    return { learner: fileLearner(file), from: `${src === "import" ? "file" : "saved"} ${file.name}` };
  }

  function showStart(): void {
    for (const s of ["founders", "pool", "import", "saved"]) $(`spSrc${s[0]!.toUpperCase()}${s.slice(1)}`).hidden = source() !== s;
    const r = resolveStart();
    $("spStartNote").textContent = typeof r === "string" ? r : regimes.size === 0 ? "Tick at least one world type." : "";
    $("spPlanDesc").textContent = typeof r === "string" ? "" : `${planSummary(r.learner.plan)}. Upkeep ${f1(planUpkeep(r.learner.plan, configFor(draw("plains", 1))))} energy/s.`;
    syncButtons();
  }

  const fillFounders = (pick?: string): void => {
    $<HTMLSelectElement>("spFounder").replaceChildren(...founders.map((f, i) => new Option(`${f.name} · ${f.plan.rayCount} rays, hidden ${f.plan.hiddenLayers.join("+")}`, String(i)))); // Option text, never HTML
    const at = founders.findIndex((f) => f.id === pick);
    if (at >= 0) input("spFounder").value = String(at);
    $("spFounderBlurb").textContent = founders[Number(input("spFounder").value)]?.blurb ?? "";
    showStart();
  };
  const fillPool = (): void => {
    const sel = $<HTMLSelectElement>("spPoolEntry");
    sel.replaceChildren(...pool.map((p, i) => new Option(`#${i + 1} · ${p.plan.rayCount} rays, hidden ${p.plan.hiddenLayers.join("+")} · fitness ${p.fitness.toFixed(0)}`, String(i))));
    if (pool.length) sel.value = String(bestFounder(pool));
    showStart();
  };
  const fillSaved = (): void => {
    const sel = $<HTMLSelectElement>("spSaved");
    const kept = favourites[sel.selectedIndex];
    favourites = loadFavourites();
    sel.replaceChildren(...favourites.map((f, i) => new Option(`${f.name} (${f.kind})`, String(i))));
    const at = kept ? favourites.findIndex((f) => f.name === kept.name && f.kind === kept.kind) : -1;
    if (at >= 0) sel.selectedIndex = at;
    showStart();
  };

  async function importFile(): Promise<void> {
    const file = input("spImportFile").files?.[0];
    const msg = $("spImportMsg");
    imported = null;
    msg.className = "msg";
    if (!file) msg.textContent = "";
    else if (file.size > MAX_FILE_BYTES) {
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

  // ---- world types and settings

  const box = $("spRegimes");
  for (const id of ALL_REGIMES) {
    const label = document.createElement("label");
    label.className = "sp-regime";
    const cb = Object.assign(document.createElement("input"), { type: "checkbox", checked: DEFAULT_REGIMES.includes(id), value: id });
    const name = Object.assign(document.createElement("b"), { textContent: REGIME_TEXT[id].name });
    const text = Object.assign(document.createElement("small"), { textContent: REGIME_TEXT[id].text });
    label.append(cb, name, text);
    box.append(label);
  }
  const syncRegimes = (): void => {
    regimes = new Set([...box.querySelectorAll<HTMLInputElement>("input")].filter((c) => c.checked).map((c) => c.value as Regime));
    $("spRegimeCount").textContent = `${regimes.size} of ${ALL_REGIMES.length}`;
    $("spRegimeCount").classList.toggle("warn", regimes.size === 0);
    showKillHint();
    showStart();
  };
  // Predation and hunt worlds pay a kill 60 energy, which teaches little without a kill bonus.
  const showKillHint = (): void => {
    $("spKillHint").hidden = !((regimes.has("predation") || regimes.has("hunt")) && form.read().killReward === 0);
  };
  const setAll = (on: boolean): void => {
    box.querySelectorAll<HTMLInputElement>("input").forEach((c) => (c.checked = on));
    syncRegimes();
  };

  let lastPreset: string | null = null; // the preset the form last matched, for the long-run settings of an edited one
  function showPreset(): void {
    showKillHint();
    const id = matchPreset(form.read());
    if (id) lastPreset = id;
    document.querySelectorAll<HTMLInputElement>("input[name=spPreset]").forEach((r) => (r.checked = r.value === id));
    $("spPresetDesc").textContent = SELFPLAY_PRESETS.find((p) => p.id === id)?.description ?? "Custom settings.";
  }

  // ---- running

  const send = (msg: SelfPlayIn): void => worker?.postMessage(msg);
  const canStart = (): boolean => (status === "idle" || status === "done") && typeof resolveStart() !== "string" && regimes.size > 0;

  function setStatus(s: SelfPlayStatus): void {
    status = s;
    view.status = s;
    const locked = s !== "idle" && s !== "done";
    $<HTMLFieldSetElement>("spCreature").disabled = locked;
    const phase = phaseOf(s === "running" || s === "stopping" ? "running" : s === "paused" ? "paused" : "idle", view.rounds.length > 0 || s === "done");
    $("spPhase").textContent = s === "stopping" ? "Stopping…" : PHASE_TEXT[phase];
    $("spPhase").dataset.state = phase;
    $("spSetup").classList.toggle("locked", locked);
    syncButtons();
  }

  function syncButtons(): void {
    const focused = document.activeElement;
    const start = $<HTMLButtonElement>("spStart"), pause = $<HTMLButtonElement>("spPause"), stopBtn = $<HTMLButtonElement>("spStop"), resetBtn = $<HTMLButtonElement>("spReset");
    const live = status === "running" || status === "paused";
    start.disabled = !canStart();
    pause.disabled = stopBtn.disabled = !live;
    pause.textContent = status === "paused" ? "Resume" : "Pause";
    resetBtn.disabled = status === "idle" && !run;
    handFocusOn(focused, [start], pause);
    handFocusOn(focused, [pause, stopBtn, resetBtn], start);
  }

  function begin(): void {
    const start = resolveStart();
    if (typeof start === "string" || regimes.size === 0) return;
    const cfg = form.read();
    const chosen = ALL_REGIMES.filter((r) => regimes.has(r));
    worker?.terminate();
    view = emptyView();
    run = { from: start.from, regimes: chosen, rounds: cfg.rounds };
    worker = new Worker(new URL("../worker/selfPlayWorker.ts", import.meta.url), { type: "module" });
    const current = worker;
    worker.onmessage = (ev: MessageEvent<SelfPlayOut>) => {
      if (worker === current) onMessage(ev.data); // a terminated run's queued messages must not reach the new view
    };
    worker.onerror = (ev) => {
      console.error("Self-play worker error", ev.error ?? ev);
      if (ev.message) return fail(ev.message);
      const failed = worker;
      void siteUpdated().then((updated) => {
        if (worker === failed) fail(updated ? "the site was updated while this page was open. Reload the page to train again." : "the training worker crashed (details in the browser console)");
      });
    };
    send({
      type: "start", learner: serialiseLearner(start.learner), settings: { ...settingsOf(cfg, chosen, presetFor(cfg, lastPreset)), ...(trainedStart(source()) ? { criticWarmup: TRAINED_START_WARMUP } : {}) }, leagueFounders: input("spLeagueFounders").checked,
      seed: Math.floor(Math.random() * 0x7fffffff), rounds: cfg.rounds, heldEvery: cfg.heldEvery, heldSeeds: HELD_SEEDS_DEFAULT, gentle: input("spGentle").checked,
      poolUrl: urls.pool, libraryUrl: urls.library, foundersUrl: urls.founders,
    });
    $("spNote").textContent = "";
    setStatus("running");
    render();
  }

  function fail(message: string): void {
    worker?.terminate();
    worker = null;
    view.error = message;
    $("spNote").textContent = `Training stopped: ${message}`;
    setStatus("idle");
    render();
  }

  function onMessage(m: SelfPlayOut): void {
    applyOut(view, m);
    if (m.type === "error") return fail(m.message);
    if (m.type === "done") {
      worker?.terminate();
      worker = null;
      setStatus("done");
    }
    render();
  }

  function pauseOrResume(): void {
    if (status === "running") {
      send({ type: "pause" });
      setStatus("paused");
    } else if (status === "paused") {
      send({ type: "resume" });
      setStatus("running");
    }
  }

  function stop(): void {
    send({ type: "stop" });
    setStatus("stopping");
  }

  function reset(): void {
    worker?.terminate();
    worker = null;
    view = emptyView();
    run = null;
    $("spNote").textContent = "";
    setStatus("idle");
    render();
  }

  // ---- display

  const fixed3 = (v: number | null | undefined): string => (v === null || v === undefined ? EMPTY : v.toFixed(3));

  function render(): void {
    const v: SelfPlayView = view;
    const last = v.rounds[v.rounds.length - 1];
    const started = v.start !== null || v.rounds.length > 0;
    $("spResults").hidden = !started;
    $("spLeagueCard").hidden = !v.league && !v.rounds.length;
    $("spIdle").hidden = started || status !== "idle";
    $("spRoundNow").textContent = String(last?.round ?? 0);
    $("spRoundTotal").textContent = run && run.rounds > 0 ? String(run.rounds) : "∞";
    $("spFill").style.width = run && run.rounds > 0 ? `${Math.min(100, ((last?.round ?? 0) / run.rounds) * 100)}%` : "0%";
    $("spSummary").textContent = run ? `${run.regimes.length} world type${run.regimes.length === 1 ? "" : "s"} · ${run.from}` : "";
    const latestHeld = v.helds[v.helds.length - 1]?.score.survival ?? v.start?.survival ?? null;
    const held = $("spHeld");
    held.textContent = fixed3(latestHeld);
    const latest = v.helds[v.helds.length - 1]?.score ?? v.start;
    if (latest?.se !== undefined) held.append(Object.assign(document.createElement("span"), { className: "se", textContent: `± ${latest.se.toFixed(3)}`, title: "Standard error over the check's seeds" }));
    if (latestHeld !== null && v.start && v.helds.length) { // no change to show before the first check after the start
      const c = heldChange(latestHeld, v.start.survival);
      held.append(Object.assign(document.createElement("span"), { className: `delta ${c.dir}`, textContent: c.text, title: "Change against the starting creature" }));
    }
    renderHeldDetail(v, latest);
    $("spStartHeld").textContent = fixed3(v.start?.survival);
    $("spBestHeld").textContent = fixed3(v.best?.score.survival);
    $("spBestAt").textContent = v.best ? ` (round ${v.best.round})` : "";
    $("spShare").textContent = last ? last.share.toFixed(3) : EMPTY;
    $("spUpdates").textContent = last ? String(v.updates) : EMPTY;
    $("spTime").textContent = last ? durationText(v.seconds) : EMPTY;
    for (const dd of document.querySelectorAll<HTMLElement>("#spResults .kpis dd, #spHeld")) dd.classList.toggle("empty", dd.textContent === EMPTY);
    const c = curves(v);
    charts.share.setData(c.share);
    charts.food.setData(c.food);
    charts.poison.setData(c.poison);
    charts.kills.setData(c.kills);
    renderLeague(v);
    $("spNote").textContent = v.error ? `Training stopped: ${v.error}` : v.notes[v.notes.length - 1] ?? "";
    const canSave = !!(v.best || v.latest);
    $<HTMLButtonElement>("spSaveFile").disabled = !canSave;
    $<HTMLButtonElement>("spSaveBrowser").disabled = !canSave;
    syncButtons();
  }

  function renderHeldDetail(v: SelfPlayView, latest: SelfPlayView["start"]): void {
    const rows = latest ? envBars(latest) : [];
    const done = settled(v), hint = latest ? sightHint(latest) : null;
    $("spHeldDetail").hidden = !rows.length && !done;
    const note = $("spSettled");
    note.hidden = !done;
    note.textContent = done ? "Training has settled: further rounds are unlikely to improve this creature. Save it and stop, or try other settings." : "";
    $("spSight").hidden = !hint;
    $("spSight").textContent = hint ?? "";
    const host = $("spEnvBars");
    host.replaceChildren(
      ...rows.map((r) => {
        const row = document.createElement("div");
        row.className = `sp-bar-row${hint && PATCH_ENVS.includes(r.id) ? " weak" : ""}`;
        const bar = document.createElement("span");
        bar.className = "bar";
        const fill = document.createElement("i");
        fill.style.width = `${Math.round(Math.min(1, Math.max(0, r.value)) * 100)}%`;
        bar.append(fill);
        row.append(Object.assign(document.createElement("span"), { className: "name", textContent: r.name, title: r.name }), bar, Object.assign(document.createElement("span"), { className: "val", textContent: r.value.toFixed(2) }));
        return row;
      }),
    );
  }

  const bars = (host: HTMLElement, rows: { name: string; share: number }[]): void => {
    host.replaceChildren(
      ...rows.map((r) => {
        const row = document.createElement("div");
        row.className = "sp-bar-row";
        const bar = document.createElement("span");
        bar.className = "bar";
        const fill = document.createElement("i");
        fill.style.width = `${Math.round(r.share * 100)}%`;
        bar.append(fill);
        row.append(Object.assign(document.createElement("span"), { className: "name", textContent: r.name, title: r.name }), bar, Object.assign(document.createElement("span"), { className: "val", textContent: `${Math.round(r.share * 100)}%` }));
        return row;
      }),
    );
  };

  function renderLeague(v: SelfPlayView): void {
    const rows = [...(v.league?.rows ?? [])].sort((a, b) => b.w - a.w);
    const body = $("spStandings").querySelector("tbody")!;
    body.replaceChildren();
    for (const r of rows) {
      const tr = body.insertRow();
      tr.insertCell().textContent = r.id.replace(/^(founder|evolved):/, "");
      tr.insertCell().textContent = r.role === "history" ? "past self" : r.role;
      tr.insertCell().textContent = r.met ? `${Math.round(r.w * 100)}%` : EMPTY;
    }
    $("spLeagueInfo").textContent = `${v.snapshots.length} snapshot${v.snapshots.length === 1 ? "" : "s"} of the creature taken so far${v.league ? `, standings at round ${v.league.round}` : ""}. Wins is the share of meetings a member outlived the others.`;
    bars($("spOpponents"), opponentMix(v.recentOpponents));
    bars($("spWorldMix"), worldMix(v.regimes).map((r) => ({ name: REGIME_TEXT[r.name as Regime]?.name ?? r.name, share: r.share })));
  }

  // ---- saving

  function currentFile(): CreatureFile | null {
    const which = radio("spWhich") === "latest" ? view.latest : view.best ?? view.latest;
    if (!which || !run) return null;
    const heldEnd = radio("spWhich") === "latest" ? view.helds.find((h) => h.round === which.round)?.score.survival : view.best?.score.survival; // only a check of this very learner
    const learner: Learner = { plan: which.learner.plan, genome: Float32Array.from(which.learner.genome) };
    const note = `${run.from}, self-play${heldEnd !== undefined && view.start ? ` survival ${view.start.survival.toFixed(2)} to ${heldEnd.toFixed(2)}` : ""}`;
    const training = { envs: run.regimes.map((r) => `selfplay-${r}`), iterations: which.round, from: note.slice(0, 80), heldStart: null, heldEnd: null, date: new Date().toISOString().slice(0, 10) }; // survival is not the reward the Arena's scores are
    return creatureFile(ARENA_KIND, input("spSaveName").value, learner, training);
  }

  function saveFile(): void {
    const f = currentFile();
    if (!f) return;
    downloadJson(`${f.name.replace(/[^a-z0-9-]+/gi, "-").toLowerCase() || "creature"}.json`, f);
    $("spSaveMsg").textContent = `Saved ${f.name} from round ${f.training.iterations}.`;
  }

  function saveBrowser(): void {
    const f = currentFile();
    if (!f) return;
    $("spSaveMsg").textContent = addFavourite(f) ? `Kept ${f.name} in this browser (up to 20).` : "This browser would not store it. Use Save creature instead.";
    fillSaved();
    onSaved();
  }

  // ---- wiring

  $("spStart").addEventListener("click", begin);
  $("spPause").addEventListener("click", pauseOrResume);
  $("spStop").addEventListener("click", stop);
  $("spReset").addEventListener("click", reset);
  $("spSaveFile").addEventListener("click", saveFile);
  $("spSaveBrowser").addEventListener("click", saveBrowser);
  box.addEventListener("change", syncRegimes);
  $("spRegimesAll").addEventListener("click", () => setAll(true));
  $("spKillSet").addEventListener("click", () => {
    form.fill({ ...form.read(), killReward: PREDATION_KILL });
    showPreset();
  });
  $("spRegimesNone").addEventListener("click", () => setAll(false));
  $("spImportFile").addEventListener("change", () => void importFile());
  $("spPoolEntry").addEventListener("change", showStart);
  $("spFounder").addEventListener("change", () => fillFounders());
  $("spSaved").addEventListener("change", showStart);
  document.querySelectorAll<HTMLInputElement>("input[name=spSource]").forEach((el) => el.addEventListener("change", showStart));
  form.init($<HTMLFormElement>("spSetup"), showPreset);
  document.querySelectorAll<HTMLInputElement>("input[name=spPreset]").forEach((el) =>
    el.addEventListener("change", () => {
      form.fill(presetConfig(el.value, form.read()));
      showPreset();
    }),
  );
  bindGentle(input("spGentle"), (on) => send({ type: "gentle", on }));

  form.fill(DEFAULT_SELFPLAY);
  showPreset();
  syncRegimes();
  fillSaved();
  setStatus("idle");
  render();
  void fetch(urls.founders)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => (founders = parseFounders(data)))
    .catch(() => (founders = []))
    .then(() => fillFounders(DEFAULT_START_FOUNDER)); // self-play from the Juggernaut makes it worse, the Grazer is the founder that can gain
  void loadPool(urls.pool).then((p) => {
    pool = p ?? [];
    fillPool();
  });
  return { show: fillSaved }; // a creature saved on the other tab shows in the list
}
