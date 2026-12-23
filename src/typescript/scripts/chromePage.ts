// Opens a page of this package in headless Chrome, served by Vite, and returns the value the page leaves in window.__out (CHROME=/path/to/chrome to pick the browser).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";

interface Reply { result?: { targetId?: string; sessionId?: string; result?: { value?: unknown } } }

// path: the page and its query under src/typescript, as "scripts/mapImage.html?map=clock".
export async function pageOutput<T>(path: string): Promise<T> {
  const root = new URL("..", import.meta.url).pathname;
  const server = await createServer({ root, configFile: join(root, "vite.config.ts"), server: { port: 0, host: "127.0.0.1" }, logLevel: "warn" });
  await server.listen();
  const addr = server.httpServer!.address() as { port: number };
  const profile = mkdtempSync(join(tmpdir(), "chromepage-"));
  const port = 9300 + Math.floor(Math.random() * 500);
  const chrome = spawn(process.env.CHROME ?? "google-chrome", ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "about:blank"], { stdio: "ignore", detached: true });
  try {
    let ver: { webSocketDebuggerUrl: string } | undefined;
    for (let i = 0; i < 100 && !ver; i++) {
      try {
        ver = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!ver) throw new Error("Chrome did not start");
    const ws = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let id = 0;
    const pending = new Map<number, (m: Reply) => void>();
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      pending.get(m.id)?.(m);
      pending.delete(m.id);
    };
    const send = (method: string, params: object = {}, sessionId?: string) =>
      new Promise<Reply>((r) => {
        pending.set(++id, r);
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      });
    const { result: t } = await send("Target.createTarget", { url: `http://127.0.0.1:${addr.port}/${path}` });
    const { result: s } = await send("Target.attachToTarget", { targetId: t!.targetId, flatten: true });
    let out: T | null = null;
    for (let i = 0; i < 600 && !out; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const r = await send("Runtime.evaluate", { expression: "window.__out ?? null", returnByValue: true }, s!.sessionId);
      out = (r.result?.result?.value as T | null) ?? null;
    }
    if (!out) throw new Error(`${path} gave no result in 5 minutes`);
    ws.close();
    return out;
  } finally {
    try {
      process.kill(-chrome.pid!, "SIGKILL");
    } catch {
      // gone already
    }
    await server.close();
    rmSync(profile, { recursive: true, force: true });
  }
}
