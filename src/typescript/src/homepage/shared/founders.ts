import { parseFounders } from "../../live/founders.ts";
import type { Founder } from "../../live/founders.ts";

let file: Promise<Founder[]> | null = null;

// The trained creatures the Live World starts from, loaded once. Empty when that fails.
export function loadFounders(): Promise<Founder[]> {
  return (file ??= fetch(new URL("live-founders.json", document.baseURI)).then(async (r) => (r.ok ? parseFounders(await r.json()) : [])).catch((error) => {
    console.error("Homepage founders:", error);
    return [];
  }));
}
