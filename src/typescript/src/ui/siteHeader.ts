// The part of the header every page shares: the way home and the links between the worlds.
import { LOGO } from "./logo.ts";

export type WorldId = "live" | "ecosystem" | "trials" | "arena";

// Icons on a 20 px grid, all made of bodies (filled) and lines.
const WORLDS: readonly { id: WorldId; name: string; short: string; icon: string }[] = [
  { id: "live", name: "Live World", short: "Live", icon: `<circle class="body" cx="10" cy="10" r="2.8" /><path d="M5.8 5.8 A6 6 0 0 0 5.8 14.2 M14.2 5.8 A6 6 0 0 1 14.2 14.2 M3.2 3.2 A9.6 9.6 0 0 0 3.2 16.8 M16.8 3.2 A9.6 9.6 0 0 1 16.8 16.8" />` },
  { id: "ecosystem", name: "Ecosystem", short: "Ecosystem", icon: `<circle class="body" cx="6.4" cy="12.6" r="3.6" /><circle class="body" cx="14.6" cy="14.6" r="1.9" /><circle class="body" cx="13.2" cy="5.8" r="2.6" /><path d="M9 9.8 L11.2 7.8" />` },
  { id: "trials", name: "Trials", short: "Trials", icon: `<circle class="body" cx="3.8" cy="14.8" r="1.6" /><circle class="body" cx="9" cy="10.8" r="2.3" /><circle class="body" cx="15.2" cy="5.8" r="3" /><path d="M7 17 H17" />` },
  { id: "arena", name: "RL Arena", short: "RL", icon: `<circle class="body" cx="10" cy="10" r="2.6" /><path d="M10 2.4 A7.6 7.6 0 1 1 3.4 6.2 M10 2.4 L7.4 0.9 M10 2.4 L7.9 4.6" />` },
];

export const worldIcon = (id: WorldId): string => `<svg viewBox="0 0 20 20" aria-hidden="true">${WORLDS.find((w) => w.id === id)!.icon}</svg>`;

// On the homepage no world is the current page, and the links start from there.
export function siteHeader(current: WorldId | "home"): string {
  const base = current === "home" ? "./" : "../";
  const link = (w: (typeof WORLDS)[number]): string =>
    `<a href="${base}${w.id}/" data-world="${w.id}" aria-label="${w.name}"${w.id === current ? ' aria-current="page"' : ""}>${worldIcon(w.id)}<span class="w-name">${w.name}</span><span class="w-short">${w.short}</span></a>`;
  return `<a class="brand" href="${base}" aria-label="Evolve World, home">${LOGO}<span>Evolve World</span></a><nav class="worlds" aria-label="Worlds">${WORLDS.map(link).join("")}</nav>`;
}
