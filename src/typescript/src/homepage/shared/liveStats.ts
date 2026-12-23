import { serverUrl } from "../../live/serverUrl.ts";
import { fetchStats, statsText, statsUrl } from "../../ui/landing/liveStats.ts";
import type { LiveStats } from "../../ui/landing/liveStats.ts";

let request: Promise<LiveStats | null> | null = null;

// How many creatures and viewers the Live World has, asked once per visit; null when the server does not answer.
export function liveStats(): Promise<LiveStats | null> {
  const local = import.meta.env.DEV || ["127.0.0.1", "localhost"].includes(location.hostname);
  return (request ??= fetchStats(statsUrl(serverUrl(location.search, local))));
}

// Writes them as one line into an element that is hidden until then, and stays hidden without an answer.
export async function showLiveStats(line: HTMLElement): Promise<void> {
  const stats = await liveStats();
  if (!stats) return;
  line.textContent = statsText(stats);
  line.hidden = false;
}
