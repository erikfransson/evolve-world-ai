import "./classic.css";
import { AUTHOR, ISSUES, PAGES, REPO, STEPS } from "../shared/content.ts";
import type { PageId } from "../shared/content.ts";
import { showLiveStats } from "../shared/liveStats.ts";
import { playSceneCards } from "./sceneCards.ts";
import { LOGO } from "../../ui/logo.ts";
import { VERSION } from "../../version.ts";

const LEDE = "Tiny creatures with neural network brains learn to find food, dodge poison and survive. Watch them evolve, right in your browser.";
const ICONS = [ // one per step of STEPS: circles to fill, paths to stroke
  `<circle cx="10" cy="16" r="5" /><path d="M15 16 L29 7 M15 16 L30 16 M15 16 L29 25" />`,
  `<circle cx="6" cy="9" r="2.5" /><circle cx="6" cy="23" r="2.5" /><circle cx="16" cy="6" r="2.5" /><circle cx="16" cy="16" r="2.5" /><circle cx="16" cy="26" r="2.5" /><circle cx="26" cy="16" r="2.5" /><path d="M8 9 L14 6 M8 9 L14 16 M8 23 L14 16 M8 23 L14 26 M18 6 L24 16 M18 16 L24 16 M18 26 L24 16" />`,
  `<circle cx="9" cy="20" r="5" /><circle cx="22" cy="10" r="3.5" /><circle cx="24" cy="24" r="3.5" /><path d="M13 17 L19 12 M14 21 L20 23" />`,
];
const DOT = `<span class="live-dot" aria-hidden="true"></span>`;

const card = (id: PageId, cls: string, before = "", after = ""): string => `
  <a class="mode ${cls}" href="${PAGES[id].href}">
    <canvas data-scene="${id}" aria-hidden="true"></canvas>
    <div class="mode-body">
      ${before}<h2>${PAGES[id].title}</h2>
      <p>${PAGES[id].text}</p>
      ${after}<span class="go">${PAGES[id].go} <span aria-hidden="true">→</span></span>
    </div>
  </a>`;

const HTML = `
<main class="landing">
  <header class="hero">
    ${LOGO}
    <h1>Evolve World</h1>
    <p class="lede">${LEDE}</p>
    <div class="cta">
      <a class="btn primary" href="${PAGES.live.href}">${DOT}Watch the Live World</a>
      <a class="btn" href="#train">Create your own</a>
    </div>
  </header>
  <section class="group featured" aria-labelledby="g-worlds">
    <h2 class="group-title" id="g-worlds">Worlds</h2>
    ${card("live", "live-card", `<span class="live-pill">${DOT}Live</span>`, `<p class="live-stats" hidden></p>`)}
    ${card("ecosystem", "wide-card")}
  </section>
  <section class="group" id="train" aria-labelledby="g-train">
    <h2 class="group-title" id="g-train">Train creatures</h2>
    <nav class="modes" aria-label="Training">${card("trials", "")}${card("arena", "")}</nav>
  </section>
  <section class="group how" aria-labelledby="g-how">
    <h2 class="group-title" id="g-how">How it works</h2>
    <ol class="steps">
      ${STEPS.map((s, i) => `<li><svg viewBox="0 0 32 32" aria-hidden="true">${ICONS[i]}</svg><h3>${s.title}</h3><p>${s.text}</p></li>`).join("")}
    </ol>
  </section>
  <footer class="foot">
    <span class="ver">Evolve World v${VERSION}</span>
    <span>${AUTHOR}</span>
    <a href="${ISSUES}">Feedback and ideas</a>
    <a href="${REPO}">Source on GitHub</a>
  </footer>
</main>`;

export function mount(root: HTMLElement): () => void {
  root.innerHTML = HTML;
  void showLiveStats(root.querySelector<HTMLElement>(".live-stats")!);
  return playSceneCards(root);
}
