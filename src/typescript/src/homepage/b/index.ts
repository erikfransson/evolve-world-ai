import "./b.css";
import type { Founder } from "../../live/founders.ts";
import { VERSION } from "../../version.ts";
import { AUTHOR, ISSUES, PAGES, REPO, STEPS } from "../shared/content.ts";
import type { PageId } from "../shared/content.ts";
import { loadFounders } from "../shared/founders.ts";
import { showLiveStats } from "../shared/liveStats.ts";
import { REALMS, realmOf } from "../shared/plate/realms.ts";
import { sceneFigure, stage } from "./stage.ts";
import type { Setting } from "../shared/plate/plate.ts";

// The homepage as a field guide: the Live World's founders are the specimens, drawn from their own bodies and brains, and the four worlds are the chapters.
const FONT = "https://fonts.googleapis.com/css2?family=Newsreader:ital,opsz,wght@0,6..72,400;1,6..72,400&display=swap";
const COVER = "oracle";

const CHAPTERS: readonly { id: PageId; no: string; line: string }[] = [
  { id: "live", no: "I", line: "One shared world that never stops" },
  { id: "ecosystem", no: "II", line: "Your own world, in this tab" },
  { id: "trials", no: "III", line: "One creature, one arena, many generations" },
  { id: "arena", no: "IV", line: "Design a creature and train it" },
];
const ARROW = `<span class="arrow" aria-hidden="true">→</span>`;

const chapter = (id: PageId, fig: number, caption: string): string => {
  const c = CHAPTERS.find((x) => x.id === id)!;
  return `
  <article class="chapter ${id}" aria-labelledby="b-${id}">
    <figure>
      <canvas data-scene="${id}" aria-hidden="true"></canvas>
      <figcaption><b>Fig. ${fig}</b> ${caption}</figcaption>
    </figure>
    <div class="words">
      <p class="no">Chapter ${c.no}</p>
      <h2 id="b-${id}">${PAGES[id].title}</h2>
      <p>${PAGES[id].text}</p>
      <a class="go" href="${PAGES[id].href}">${PAGES[id].go} ${ARROW}</a>
    </div>
  </article>`;
};

const HTML = `
<main>
  <section class="cover" aria-labelledby="b-title">
    <figure class="front">
      <canvas aria-hidden="true"></canvas>
      <figcaption hidden></figcaption>
    </figure>
    <h1 id="b-title">Evolve <span>World</span></h1>
    <div class="intro">
      <p class="lede">A field guide to creatures that live in a computer. Each has a body, a fan of rays to see with and a small neural network for a brain. Nobody wrote their behaviour. They learned it, and they pass it on to their children.</p>
      <p class="acts"><a class="button" href="${PAGES.live.href}">${PAGES.live.go} ${ARROW}</a> <a class="go to-founders" href="#founders" hidden>Meet the founders</a></p>
      <p class="census" hidden></p>
    </div>
  </section>

  <nav class="contents" aria-label="Worlds">
    <ol>
      ${CHAPTERS.map((c) => `<li><a href="${PAGES[c.id].href}"><span class="no">${c.no}</span><span class="name">${PAGES[c.id].title}</span><span class="line">${c.line}</span>${ARROW}</a></li>`).join("")}
    </ol>
  </nav>

  <section class="live" aria-labelledby="b-live">
    <figure class="foldout">
      <div class="map">
        <canvas data-scene="live" aria-hidden="true"></canvas>
        ${REALMS.map((r) => `<a data-founder="${r.founder}" style="left:${r.x * 100}%;top:${r.y * 100}%">${r.title}</a>`).join("")}
      </div>
      <figcaption><b>Fig. 2</b> The Six Realms from above. The ground is the real map. The dots show how families spread and are not live data. Choose a realm to see its founder.</figcaption>
    </figure>
    <div class="words">
      <p class="no">Chapter I</p>
      <h2 id="b-live">Live World</h2>
      <p>${PAGES.live.text}</p>
      <p class="census" hidden></p>
      <a class="button" href="${PAGES.live.href}">${PAGES.live.go} ${ARROW}</a>
    </div>
  </section>

  <section class="key" aria-labelledby="b-key">
    <h2 id="b-key">How to read a plate</h2>
    <dl>
      <div><dt>${STEPS[0].title}</dt><dd>Above the line is what the creature senses. Each ray reports the first thing it meets and how close it is. Filled dots are food, open rings are poison, circles with a pointer are other creatures.</dd></div>
      <div><dt>${STEPS[1].title}</dt><dd>Below the line is its brain. What the rays report enters at the top. A coloured line pushes the neuron it leads to up, a grey line holds it down. The bottom row sets turn, thrust and what to remember. Thrust is the push that moves the creature forward.</dd></div>
      <div><dt>${STEPS[2].title}</dt><dd>${STEPS[2].text}</dd></div>
    </dl>
  </section>

  <section class="founders" id="founders" aria-labelledby="b-founders" hidden>
    <header>
      <h2 id="b-founders">The founders</h2>
      <p>A new Live World starts with copies of these six, each kind in its own realm. All plates have one scale and show the creatures' real brains. Point at a plate or scroll to it, and the creature starts to move.</p>
    </header>
    <div class="plates"></div>
  </section>

  <section class="worlds" aria-label="More worlds">
    ${chapter("ecosystem", 9, "Families in one colour each. A ring marks a birth.")}
    ${chapter("trials", 10, "One creature and the rays it finds food with.")}
    ${chapter("arena", 11, "Four training worlds. The gold creature is the learner.")}
  </section>

  <footer>
    <p class="name">Evolve World</p>
    <p>Version ${VERSION}. ${AUTHOR}.<br />The creatures in Figs. 1 and 3 to 8 run in the simulation's own engine and steer with their own brains.</p>
    <p><a href="${ISSUES}">Feedback and ideas</a> <a href="${REPO}">Source on GitHub</a></p>
  </footer>
</main>`;

const count = (n: number): string => n.toLocaleString("en");
const sum = (a: readonly number[]): number => a.reduce((x, y) => x + y, 0);
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.textContent = text;
  return e;
}

// The plate of one founder. Every fact is read from the founders file.
function specimen(f: Founder, fig: number): { article: HTMLElement; canvas: HTMLCanvasElement } {
  const { plan } = f;
  const realm = realmOf(f.id);
  const article = make("article", "plate");
  article.id = f.id;
  article.tabIndex = 0;
  article.style.setProperty("--spot-h", String(realm?.ink ?? 145));
  const head = make("p", "tag");
  head.append(make("b", "", `Fig. ${fig}`), make("span", "", realm?.title ?? ""));
  const canvas = make("canvas", "");
  canvas.setAttribute("aria-hidden", "true");
  const name = make("h3", "", f.name);
  name.id = `b-${f.id}`;
  article.setAttribute("aria-labelledby", name.id);
  const facts = make("dl", "facts");
  const rows: [string, string][] = [
    ["Rays", `${plan.rayCount} over ${Math.round((plan.raySpread * 180) / Math.PI)}°`],
    ["Range", `${count(plan.rayLength)} units`],
    ["Neurons", plan.hiddenLayers.join(" + ")],
    ["Memory", `${plan.memoryShort} short, ${plan.memoryLong} long`],
    ["Weights", count(f.genome.length)],
  ];
  for (const [k, v] of rows) {
    const row = make("div", "");
    row.append(make("dt", "", k), make("dd", "", v));
    facts.append(row);
  }
  article.append(head, canvas, name, make("p", "blurb", f.blurb), facts);
  return { article, canvas };
}

const coverCaption = (f: Founder): string => {
  const { plan } = f;
  const [first] = plan.hiddenLayers;
  const layers = plan.hiddenLayers.every((n) => n === first) ? `${plural(plan.hiddenLayers.length, "layer")} of ${first} neurons` : plural(sum(plan.hiddenLayers), "neuron");
  return `${f.name}, simulated on this page. Above the line, its ${plan.rayCount} rays and what they meet. Below it, the brain that steers: ${layers} and ${plural(plan.memoryShort + plan.memoryLong, "unit")} of memory.`;
};

// Wide screens: the title stands on the line at the left and the creature sits on it at the right (b.css puts both at --line). Narrow: the figure has its own box.
function coverSetting(w: number, h: number): Setting {
  if (w >= 900) {
    const y = Math.round(h * 0.56);
    const reach = Math.min(y - 66, w * 0.27);
    return { x: Math.round(w * 0.685), y, scale: reach / 170, rootsW: Math.min(w * 0.48, 2 * reach), rootsH: h - y - 52, line: [w * 0.044, w * 0.956] };
  }
  const reach = Math.min(w * 0.46, h * 0.5);
  return { x: w / 2, y: Math.round(reach + 8), scale: reach / 170, rootsW: w * 0.84, rootsH: h - reach - 8, line: [0, w] };
}
const plateSetting = (w: number, h: number): Setting => {
  const reach = Math.min(w * 0.47, h * 0.5);
  return { x: w / 2, y: Math.round(reach + 6), scale: reach / 170, rootsW: w * 0.8, rootsH: h - reach - 6, line: [0, w] };
};

export function mount(root: HTMLElement): () => void {
  const font = document.createElement("link");
  font.rel = "stylesheet";
  font.href = FONT;
  document.head.append(font);
  root.innerHTML = HTML;
  for (const line of root.querySelectorAll<HTMLElement>(".census")) void showLiveStats(line);

  const scenes = [...root.querySelectorAll<HTMLCanvasElement>("canvas[data-scene]")].map((c) => sceneFigure(c, c.dataset.scene as PageId));
  let gone = false;
  let stop = stage(root, scenes);

  // The specimens need the engine and the founders file, so they come after the first paint. Without the file the guide shows its other chapters.
  const showSpecimens = async (): Promise<void> => {
    const [founders, { Plate }, { Life }] = await Promise.all([loadFounders(), import("../shared/plate/plate.ts"), import("../shared/plate/life.ts")]);
    if (gone || founders.length === 0) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const others = (f: Founder): Founder[] => founders.filter((o) => o !== f);
    const star = founders.find((f) => f.id === COVER) ?? founders[0]!;
    const cover = new Plate(root.querySelector<HTMLCanvasElement>(".front canvas")!, new Life(star, others(star), 11), coverSetting, { labels: true, grow: !still });
    if (still) cover.preview(400);
    const caption = root.querySelector<HTMLElement>(".front figcaption")!;
    caption.append(make("b", "", "Fig. 1"), ` ${coverCaption(star)}`);
    caption.hidden = false;
    const row = root.querySelector<HTMLElement>(".plates")!;
    const plates = founders.map((f, i) => {
      const { article, canvas } = specimen(f, i + 3);
      row.append(article);
      return new Plate(canvas, new Life(f, others(f), 21 + i), plateSetting);
    });
    root.querySelectorAll<HTMLElement>(".founders, .to-founders").forEach((e) => (e.hidden = false));
    for (const a of root.querySelectorAll<HTMLAnchorElement>("a[data-founder]")) if (founders.some((f) => f.id === a.dataset.founder)) a.href = `#${a.dataset.founder}`;
    stop();
    stop = stage(root, [cover, ...plates, ...scenes]);
  };
  showSpecimens().catch(() => {});

  return () => {
    gone = true;
    stop();
    font.remove();
  };
}
