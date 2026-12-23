import "./c.css";
import { AUTHOR, ISSUES, PAGES, REPO, STEPS } from "../shared/content.ts";
import type { PageId } from "../shared/content.ts";
import { animate } from "../shared/animate.ts";
import { liveStats } from "../shared/liveStats.ts";
import { VERSION } from "../../version.ts";
import { heroStage } from "./hero.ts";
import { CLOCK } from "./stage.ts";
import { tileStages } from "./tiles.ts";

const letters = (word: string): string => [...word].map((l) => `<span data-letter="${l}">${l}</span>`).join("");
const ARROW = `<svg viewBox="0 0 20 12" aria-hidden="true"><path d="M1 6 H18 M13 1 L18 6 L13 11" /></svg>`;
const go = (id: PageId): string => `<span class="go">${PAGES[id].go}${ARROW}</span>`;

const HOW = [ // one flat drawing per step of STEPS
  `<circle cx="22" cy="40" r="15" /><path d="M37 34 L78 10 M39 40 L88 40 M37 46 L78 70" /><circle cx="80" cy="9" r="5" /><circle cx="90" cy="40" r="5" /><circle cx="80" cy="71" r="5" />`,
  `<path d="M12 18 L50 40 M12 40 L50 14 M12 62 L50 66 M12 18 L50 66 M50 14 L88 40 M50 40 L88 40 M50 66 L88 40" /><circle cx="12" cy="18" r="7" /><circle cx="12" cy="40" r="7" /><circle cx="12" cy="62" r="7" /><circle cx="50" cy="14" r="7" /><circle cx="50" cy="40" r="7" /><circle cx="50" cy="66" r="7" /><circle cx="86" cy="40" r="11" />`,
  `<path d="M24 40 L74 16 M24 40 L74 62" /><circle cx="22" cy="40" r="16" /><circle class="b" cx="78" cy="16" r="12" /><circle class="c" cx="78" cy="62" r="14" />`,
];

const HTML = `
<main>
  <section class="hero" aria-labelledby="pg-title">
    <canvas class="world" role="img" aria-label="A small world of creatures that look for food. Their rays stop at the letters of the title."></canvas>
    <h1 id="pg-title" aria-label="Evolve World"><span class="word" aria-hidden="true">${letters("Evolve")}</span><span class="word two" aria-hidden="true">${letters("World")}</span></h1>
    <div class="intro" data-wall>
      <p>These creatures steer with small neural networks. <b class="with-mouse">Click to feed them, drag to draw a trail.</b><b class="with-touch">Tap to feed them, drag sideways to draw a trail.</b></p>
      <div class="ways">
        <a class="btn main" href="${PAGES.live.href}">Watch the Live World</a>
        <a class="btn" href="#worlds">See all four worlds</a>
      </div>
    </div>
    <section class="mind" data-wall aria-label="The brain of one creature">
      <header>
        <span class="mind-dot" aria-hidden="true"></span><b class="mind-name"></b>
        <span class="mind-stat">Sees <b class="mind-sees"></b></span>
        <span class="mind-stat">Eaten <b class="mind-ate">0</b></span>
      </header>
      <canvas aria-hidden="true"></canvas>
      <div class="keys"><button type="button" class="mind-feed">Feed it</button><button type="button" class="mind-next">Next creature</button></div>
    </section>
  </section>

  <nav class="worlds" id="worlds" aria-labelledby="pg-worlds">
    <h2 id="pg-worlds">Four worlds to play in</h2>
    <a class="tile live" href="${PAGES.live.href}">
      <div class="words">
        <h3>${PAGES.live.title}</h3>
        <p>One world that everybody shares. It never stops.</p>
        <p class="count" hidden><b></b> <span></span></p>
        ${go("live")}
      </div>
      <canvas data-tile="live" aria-hidden="true"></canvas>
    </a>
    <a class="tile eco" href="${PAGES.ecosystem.href}">
      <canvas data-tile="ecosystem" aria-hidden="true"></canvas>
      <div class="words" data-wall><h3>${PAGES.ecosystem.title}</h3><p>Your own world. Set the rules and see who lasts.</p>${go("ecosystem")}</div>
    </a>
    <a class="tile trials" href="${PAGES.trials.href}">
      <canvas data-tile="trials" aria-hidden="true"></canvas>
      <div class="words" data-wall><h3>${PAGES.trials.title}</h3><p>One creature, one arena. The best have children.</p>${go("trials")}</div>
    </a>
    <a class="tile arena" href="${PAGES.arena.href}">
      <div class="words"><h3>${PAGES.arena.title}</h3><p>Build a creature and train its brain.</p>${go("arena")}</div>
      <div class="box"><canvas data-tile="before" aria-hidden="true"></canvas><p>Random brain, eaten <b class="score">0</b></p></div>
      <div class="box"><canvas data-tile="after" aria-hidden="true"></canvas><p>Trained brain, eaten <b class="score">0</b></p></div>
    </a>
  </nav>

  <section class="how" aria-labelledby="pg-how">
    <h2 id="pg-how">How it works</h2>
    <ol>${STEPS.map((s, i) => `<li><svg viewBox="0 0 100 80" aria-hidden="true">${HOW[i]}</svg><h3>${s.title}</h3><p>${s.text}</p></li>`).join("")}</ol>
  </section>
</main>
<footer>
  <span>Evolve World v${VERSION}</span>
  <span>${AUTHOR}</span>
  <a href="${ISSUES}">Feedback and ideas</a>
  <a href="${REPO}">Source on GitHub</a>
</footer>`;

export function mount(root: HTMLElement): () => void {
  root.innerHTML = HTML;
  const gone = new AbortController();
  const { signal } = gone;
  const hero = heroStage(root, signal);
  const { tiles, stages } = tileStages(root);
  const rooms = [hero, ...stages];

  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const settle = (): void => rooms.forEach((s) => (s.still = reduced.matches));
  settle();
  reduced.addEventListener("change", settle, { signal });

  const stop = animate([hero, ...tiles], CLOCK);

  // The headline's letters are walls, so the walls are placed again once its font is there.
  document.fonts?.load('100px "Archivo Black"').then(
    () => {
      if (signal.aborted) return;
      hero.layout(true);
      hero.draw();
    },
    () => {}, // the fallback font's letters stay
  );

  void liveStats().then((stats) => {
    if (signal.aborted || !stats?.creatures) return;
    const line = root.querySelector<HTMLElement>(".count")!;
    line.querySelector("b")!.textContent = stats.creatures.toLocaleString("en");
    line.querySelector("span")!.textContent = stats.creatures === 1 ? "creature alive now" : "creatures alive now";
    line.hidden = false;
  });

  return () => {
    stop();
    gone.abort();
  };
}
