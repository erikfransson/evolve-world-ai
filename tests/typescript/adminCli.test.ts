// @vitest-environment node
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error the web tsconfig finds no types for the server's ws
import { WebSocketServer } from "../../server/node_modules/ws/wrapper.mjs";

// The admin port drops a wrong token without a word (admin.ts), so the command line has to say what is likely wrong, and never the token.
it("npm run admin says what to check when the port refuses it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "admin-cli-"));
  const port = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  onTestFinished(() => {
    port.close();
    rmSync(dir, { recursive: true });
  });
  writeFileSync(join(dir, "admin-token"), "stale-token-of-a-test");
  await new Promise((r) => port.once("listening", r));
  port.on("connection", (ws: { on(e: "message", f: () => void): void; terminate(): void }) => ws.on("message", () => ws.terminate()));
  const run = spawn(process.execPath, [fileURLToPath(new URL("../../server/src/adminCli.ts", import.meta.url)), "status"], {
    env: { PATH: process.env.PATH, LIVE_ADMIN_PORT: String((port.address() as AddressInfo).port), LIVE_STATE_DIR: dir },
  });
  let said = "";
  run.stdout.on("data", (d: Buffer) => (said += d));
  run.stderr.on("data", (d: Buffer) => (said += d));
  const code = await new Promise((r) => run.on("close", r));
  expect(code).toBe(1);
  expect(said).toContain("check LIVE_STATE_DIR");
  expect(said).not.toContain("stale-token-of-a-test");
});
