import { siteHeader } from "./siteHeader.ts";
import type { WorldId } from "./siteHeader.ts";

// Markup the world pages share. Their html files name a part, as in <part-tip>What the number means.</part-tip>, and the build writes it out
// (vite.config.ts), so it is there on the first paint. Nothing here touches the DOM, since the build config loads it in Node.

// text is ready for an attribute.
export const tip = (text: string): string => `<span class="tip" tabindex="0" role="img" aria-label="${text}" data-tip="${text}">ⓘ</span>`;

const PARTS: Readonly<Record<string, (text: string) => string>> = {
  header: (page) => siteHeader(page as WorldId | "home"),
  tip,
  fold: (card) => `<button class="ov-toggle" type="button" aria-expanded="true" aria-label="Minimise ${card}" title="Minimise">−</button>`, // of a card, see overlays.ts
  "lock-note": (text) => `<div class="lock-note"><span>${text}</span><button class="mini" type="button" aria-expanded="false">Show</button></div>`,
  "dock-toggle": () =>
    `<button class="dock-toggle plate" type="button"><svg viewBox="0 0 20 20" aria-hidden="true"><rect class="side" x="3" y="4" width="5" height="12" /><rect x="2.8" y="3.8" width="14.4" height="12.4" rx="2" /><path d="M8 4 V16" /></svg></button>`,
  "zoom-keys": (fitTitle) => `<div class="zoom-keys plate" role="group" aria-label="Zoom">
          <button id="zoomIn" type="button" aria-label="Zoom in" title="Zoom in">+</button>
          <button id="zoomOut" type="button" aria-label="Zoom out" title="Zoom out">−</button>
          <button id="zoomFit" type="button" aria-label="Fit world to view" title="${fitTitle}">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" /></svg>
          </button>
        </div>`,
  gentle: () => `<div class="toggle"><span class="lbl"><label class="name" for="gentle">Gentle on CPU</label>${tip("Leaves room for your other programs: one core stays free and the simulation backs off when your computer is busy. Turn off for maximum speed.")}</span><input id="gentle" type="checkbox" role="switch" checked /></div>`,
  "view-button": () =>
    `<summary aria-label="View options"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h7M14 6h3M3 14h3M10 14h7" /><circle cx="12" cy="6" r="2" /><circle cx="8" cy="14" r="2" /></svg><span>View</span></summary>`,
};

export const fillParts = (html: string): string =>
  html.replace(/<part-([a-z-]+)>([^<]*)<\/part-\1>/g, (_, name: string, text: string) => {
    const part = PARTS[name];
    if (!part) throw new Error(`no page part "${name}"`);
    return part(text);
  });
