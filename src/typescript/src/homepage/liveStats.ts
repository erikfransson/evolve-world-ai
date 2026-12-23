import { serverUrl } from "../live/serverUrl.ts";

// How many creatures and viewers the Live World has, from the server's GET /stats. Anything unexpected shows nothing.
export interface LiveStats {
  creatures: number;
  viewers: number;
}

const MAX_BYTES = 512;

// The stats address for a WebSocket server address: same host, http(s) instead of ws(s).
export function statsUrl(server: string): string {
  const u = new URL(server);
  u.protocol = u.protocol === "wss:" ? "https:" : "http:";
  u.pathname = "/stats";
  u.search = "";
  u.hash = "";
  return u.href;
}

// Whole numbers in range, or null.
export function parseStats(text: string): LiveStats | null {
  if (text.length > MAX_BYTES) return null;
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof j !== "object" || j === null) return null;
  const { creatures, viewers } = j as Record<string, unknown>;
  const ok = (v: unknown, max: number): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;
  return ok(creatures, 1e6) && ok(viewers, 1e5) ? { creatures, viewers } : null;
}

export function statsText(s: LiveStats): string {
  const watching = s.viewers > 0 ? ` · ${s.viewers.toLocaleString("en")} watching` : "";
  if (s.creatures === 0) return `No creatures right now, add the first one${watching}`;
  return `${s.creatures.toLocaleString("en")} ${s.creatures === 1 ? "creature" : "creatures"} alive${watching}`;
}

// One request, given up after timeoutMs; null on any failure.
export async function fetchStats(url: string, timeoutMs = 5000): Promise<LiveStats | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), credentials: "omit", referrerPolicy: "no-referrer" });
    if (!r.ok || !r.body) return null;
    // The size is checked after every chunk, so at most MAX_BYTES plus one chunk is held and a hostile server cannot fill the tab's memory.
    const reader = r.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
      if (size > MAX_BYTES) {
        void reader.cancel();
        return null;
      }
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const p of parts) {
      bytes.set(p, at);
      at += p.length;
    }
    return parseStats(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

// Writes them as one line into an element that is hidden until then, and stays hidden without an answer.
export async function showLiveStats(line: HTMLElement): Promise<void> {
  const local = import.meta.env.DEV || ["127.0.0.1", "localhost"].includes(location.hostname);
  const stats = await fetchStats(statsUrl(serverUrl(location.search, local)));
  if (!stats) return;
  line.textContent = statsText(stats);
  line.hidden = false;
}
