import "./observatory.css";
import { showLiveStats } from "./liveStats.ts";
import { worldIcon } from "../ui/siteHeader.ts";
import type { WorldId } from "../ui/siteHeader.ts";
import { VERSION } from "../version.ts";
import { atlasLayer } from "./atlas.ts";
import type { Below } from "./below.ts";
import { Ground } from "./ground.ts";
import { loadFounders } from "./founders.ts";
import { runLayers } from "./loop.ts";

// The homepage below the site's header. The first screen is the Live map from above, and each section below is one step closer: the crowd of one
// realm, one creature and what it sees, the brain inside it. Each step leads into one of the ways to play.
const REPO = "https://github.com/erikfransson/evolve-world-ai";
const FONT = "https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@112..125,500..700&display=swap";
const ARROW = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12 H19 M13 6 L19 12 L13 18" /></svg>`;

const button = (id: WorldId, label: string): string => `<a class="btn" href="${id}/">${worldIcon(id)}<span>${label}</span>${ARROW}</a>`;

// The four ways in, once more at the end, each with what sets it apart.
const WAYS: readonly [WorldId, string, string][] = [
  ["live", "Live World", "One shared world that never stops. Add your own creature and see if its family survives."],
  ["ecosystem", "Ecosystem", "Your own world in this tab. Set the food, the poison and the seasons."],
  ["trials", "Trials", "Every creature is tested alone in its own arena. The best ones breed."],
  ["arena", "RL Arena", "Design a body, train its brain, save the ones you like."],
];

const HTML = `
<main>
  <section class="orbit" data-world="live" aria-labelledby="a-title">
    <canvas class="view" aria-hidden="true"></canvas>
    <div class="orbit-text">
      <h1 id="a-title">Evolve World</h1>
      <div class="orbit-row">
        <div>
          <p class="lede">One shared world of six realms. Its creatures have small neural networks for brains and evolve to find food and stay alive.</p>
          <p class="map-note">Real map. The moving dots are drawn, not live data.</p>
          <p class="go">${button("live", "Watch Live World")}<span class="live-stats" hidden></span></p>
        </div>
        <p class="closer"><a href="#closer">Go closer<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4 V19 M6 13 L12 19 L18 13" /></svg></a></p>
      </div>
    </div>
  </section>

  <section class="realm" id="closer" data-world="ecosystem" aria-labelledby="a-realm">
    <canvas class="view" aria-hidden="true"></canvas>
    <div class="panel">
      <h2 id="a-realm">Every dot is a creature</h2>
      <p>It eats, bumps into others and burns energy. With enough saved up it has a child, whose brain is a slightly changed copy of its own. Creatures that find more food have more children, so good brains spread.</p>
      <p class="now" hidden>This crowd is running in your browser. <b class="alive"></b> alive, <b class="born"></b> born while you watch. <span class="hint">Pick one to follow it.</span></p>
      <p class="way">${button("ecosystem", "Run Ecosystem")}<span>Your own world. Set the food, the poison and the seasons, then see what evolves.</span></p>
    </div>
  </section>

  <section class="sight" data-world="trials" aria-labelledby="a-sight">
    <div class="disc">
      <canvas aria-hidden="true"></canvas>
      <dl class="card" hidden>
        <div><dt>Family</dt><dd class="family"></dd></div>
        <div><dt>Age</dt><dd class="age"></dd></div>
        <div><dt>Eaten</dt><dd class="eaten"></dd></div>
        <div><dt>Children</dt><dd class="children"></dd></div>
      </dl>
    </div>
    <div class="panel">
      <h2 id="a-sight">This is all it can see</h2>
      <p><span class="ray-count">A fan of</span> rays reach out from its body. Each one stops at the first thing it meets and reports what that is and how far away.</p>
      <ul class="key">
        <li class="k-food">Food</li><li class="k-poison">Poison</li><li class="k-wall">Wall</li><li class="k-other">Another creature</li>
      </ul>
      <p><button type="button" class="another">Follow another creature</button></p>
      <p class="way">${button("trials", "Run Trials")}<span>Each creature is tested alone in its own arena. Press Start and watch generations learn to find food.</span></p>
    </div>
  </section>

  <section class="mind" data-world="arena" aria-labelledby="a-mind">
    <div class="panel">
      <h2 id="a-mind">This is how it decides</h2>
      <p>The same creature, seen from inside. What the rays report enters at the edge and passes from ring to ring<span class="neuron-count"></span>. Two numbers come out in the middle: turn, and thrust, the push that moves it forward.</p>
      <p><span class="plus">Red</span> connections push a neuron up, <span class="minus">blue</span> ones hold it down. Nobody wrote these rules.</p>
      <p class="way">${button("arena", "Train in RL Arena")}<span>Design a creature, let it practise in small worlds and watch its brain improve.</span></p>
    </div>
    <div class="disc"><canvas aria-hidden="true"></canvas></div>
  </section>

  <section class="brains" data-world="live" aria-labelledby="a-brains" hidden>
    <div class="panel">
      <h2 id="a-brains">Six families, six brains</h2>
      <p>A new Live World starts with copies of these six, each family in its own realm. This one is alive on this page. What its rays meet above the line lights up its brain below.</p>
      <p class="who"><strong class="name"></strong><span class="home"></span><span class="facts"></span></p>
      <p class="way">${button("live", "Watch them live")}<span>See which families are still alive today.</span></p>
    </div>
    <canvas class="star" aria-hidden="true"></canvas>
    <div class="picks" role="group" aria-label="Families"></div>
  </section>

  <nav class="ways" aria-labelledby="a-ways">
    <h2 id="a-ways">Four ways in</h2>
    <ul>
      ${WAYS.map(([id, title, text]) => `<li><a href="${id}/"><strong>${title}</strong><span>${text}</span>${ARROW}</a></li>`).join("")}
    </ul>
  </nav>
</main>
<footer>
  <span>Evolve World v${VERSION}</span>
  <span>Created by Erik Fransson</span>
  <a href="${REPO}/issues">Feedback and ideas</a>
  <a href="${REPO}">Source on GitHub</a>
</footer>`;

const TEXT_EVERY = 500; // ms between updates of the numbers
const COUNT_WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve"];
const countWord = (n: number): string => COUNT_WORDS[n] ?? String(n);

function loadFont(): void {
  if (document.querySelector(`link[href="${FONT}"]`)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = FONT;
  document.head.append(link);
}

// Fills root and returns the stop: every animation, timer and listener ends.
export function mount(root: HTMLElement): () => void {
  root.innerHTML = HTML;
  loadFont();
  const $ = <T extends Element = HTMLElement>(q: string): T => root.querySelector<T>(q)!;
  const listening = new AbortController();
  const { signal } = listening;
  void showLiveStats($(".live-stats"));

  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const large = Math.max(innerWidth, innerHeight * 1.6) * Math.min(2, devicePixelRatio || 1) > 1500;
  let below: Below | null = null;

  // The numbers beside the pictures, from the world on screen.
  let written = 0;
  let followed = -1;
  function write(now: number): void {
    const life = below?.life();
    const m = life?.followed;
    if (!life || !m || (now - written < TEXT_EVERY && m.id === followed)) return;
    written = now;
    $(".alive").textContent = String(life.eco.population);
    $(".born").textContent = String(life.born);
    $(".age").textContent = `${Math.round(m.ageTicks * life.eco.config.dt)} s`;
    $(".eaten").textContent = String(m.eaten);
    $(".children").textContent = String(m.children);
    if (m.id === followed) return;
    followed = m.id;
    const { plan } = m.creature;
    $(".family").textContent = life.familyOf(m);
    $(".ray-count").textContent = countWord(plan.rayCount);
    $(".neuron-count").textContent = `, ${plan.hiddenLayers.reduce((a, b) => a + b, 0)} neurons in all`;
    $(".now").hidden = $(".card").hidden = false;
  }

  const ground = new Ground(large, () => loop.redraw());
  const loop = runLayers([atlasLayer($<HTMLCanvasElement>(".orbit canvas"), ground, reduced.matches)], write);

  // The engine and the closer views come after the first screen is up.
  const later = setTimeout(() => {
    import("./below.ts").then(({ buildBelow }) => {
      if (signal.aborted) return;
      const canvases = { realm: $<HTMLCanvasElement>(".realm canvas"), sight: $<HTMLCanvasElement>(".sight canvas"), mind: $<HTMLCanvasElement>(".mind canvas") };
      below = buildBelow(canvases, ground, large, () => loop.redraw());
      loop.add(below.layers);
    }).catch((error) => console.error("Homepage sections:", error));
    Promise.all([import("./brains.ts"), loadFounders()]).then(([{ brainLayers }, founders]) => {
      if (!signal.aborted && founders.length > 0) loop.add(brainLayers($(".brains"), founders, () => reduced.matches, signal, () => loop.redraw()));
    }).catch((error) => console.error("Homepage brains:", error)); // the section then stays hidden
  }, 200);

  // The header's link to the world a section leads to is marked while that section is in the middle of the screen.
  const links = document.querySelectorAll<HTMLElement>(".home-top .worlds a");
  const inMiddle = new Set<Element>(); // two sections lead to the Live World
  const middle = new IntersectionObserver((entries) => {
    for (const e of entries) e.isIntersecting ? inMiddle.add(e.target) : inMiddle.delete(e.target);
    for (const a of links) a.classList.toggle("here", [...inMiddle].some((s) => (s as HTMLElement).dataset.world === a.dataset.world));
  }, { rootMargin: "-50% 0px" });
  for (const section of root.querySelectorAll("[data-world]")) middle.observe(section);

  $(".realm canvas").addEventListener("click", (e) => {
    if (below?.realm.pickAt(e.offsetX, e.offsetY)) loop.redraw();
  }, { signal });
  $(".another").addEventListener("click", () => {
    const life = below?.life();
    if (!life) return;
    life.follow(life.pick());
    loop.redraw();
  }, { signal });

  return () => {
    listening.abort();
    clearTimeout(later);
    middle.disconnect();
    ground.stop();
    loop.stop();
  };
}
