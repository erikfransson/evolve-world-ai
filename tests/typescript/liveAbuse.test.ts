// @vitest-environment node
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { join } from "node:path";
// @ts-expect-error the web tsconfig finds no types for the server's ws
import { WebSocket, WebSocketServer } from "../../server/node_modules/ws/wrapper.mjs";
import { loadOverrides, startAdmin } from "../../server/src/admin.ts";
import { dropReason } from "../../server/src/clients.ts";
import type { ClientState } from "../../server/src/clients.ts";
import { LIMITS } from "../../server/src/config.ts";
import { LiveWorld } from "../../server/src/liveWorld.ts";
import { scratchDir, smallConfig } from "./liveHelpers.ts";
import { StateStore } from "../../server/src/state.ts";
import { loadFounders } from "../../server/src/founders.ts";
import { wireName } from "../../src/typescript/src/live/add.ts";

const tmp = (): string => scratchDir("evolve-abuse-");

describe("admin overrides", () => {
  it("merges a new change into the ones saved before a restart", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "admin-overrides.json"), JSON.stringify({ "eco.hueDrift": 10 }));
    const world = new LiveWorld(smallConfig(), null);
    const saved = loadOverrides(dir, world);
    const admin = startAdmin("127.0.0.1", 62517, "tok", world, dir, dir, saved, { pause() {}, resume() {}, paused: () => false, saveNow: async () => "", listSaves: () => [], loadSave: async () => "", stop() {}, blankName: async () => 0, renameName: async () => 0, reset: async () => "" });
    const ws = new WebSocket("ws://127.0.0.1:62517/");
    const replies: { t: string }[] = [];
    ws.on("message", (d: Buffer) => replies.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ t: "auth", token: "tok" }));
    ws.send(JSON.stringify({ t: "set-config", changes: { "mutation.rate": 0.1 } }));
    await vi.waitFor(() => expect(replies.map((m) => m.t)).toEqual(["authed", "config"]));
    expect(JSON.parse(readFileSync(join(dir, "admin-overrides.json"), "utf8"))).toEqual({ "eco.hueDrift": 10, "mutation.rate": 0.1 });
    ws.close();
    admin.close();
  });
});

describe("admin overrides after a rollback", () => {
  it("keep the keys this version does not know when the admin changes a setting, so rolling forward finds them", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "admin-overrides.json"), JSON.stringify({ "eco.someFutureSetting": 3, "eco.hueDrift": 10 }));
    const world = new LiveWorld(smallConfig(), null);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const saved = loadOverrides(dir, world);
    err.mockRestore();
    expect(saved).toEqual({ "eco.hueDrift": 10 });
    const admin = startAdmin("127.0.0.1", 62532, "tok", world, dir, dir, saved, { pause() {}, resume() {}, paused: () => false, saveNow: async () => "", listSaves: () => [], loadSave: async () => "", stop() {}, blankName: async () => 0, renameName: async () => 0, reset: async () => "" });
    const ws = new WebSocket("ws://127.0.0.1:62532/");
    const replies: { t: string }[] = [];
    ws.on("message", (d: Buffer) => replies.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ t: "auth", token: "tok" }));
    ws.send(JSON.stringify({ t: "set-config", changes: { "mutation.rate": 0.1 } }));
    await vi.waitFor(() => expect(replies.map((m) => m.t)).toEqual(["authed", "config"]));
    expect(JSON.parse(readFileSync(join(dir, "admin-overrides.json"), "utf8"))).toEqual({ "eco.someFutureSetting": 3, "eco.hueDrift": 10, "mutation.rate": 0.1 });
    ws.close();
    admin.close();
  });
});

describe("admin socket before auth", () => {
  it("closes on any message that is not a JSON object, as it does for other malformed input, and answers none", async () => {
    const world = new LiveWorld(smallConfig(), null);
    const dir = tmp();
    const admin = startAdmin("127.0.0.1", 62541, "tok", world, dir, dir, {}, { pause() {}, resume() {}, paused: () => false, saveNow: async () => "", listSaves: () => [], loadSave: async () => "", stop() {}, blankName: async () => 0, renameName: async () => 0, reset: async () => "" });
    for (const text of ["null", "5", "true", '"auth"', "[1]"]) {
      const ws = new WebSocket("ws://127.0.0.1:62541/");
      const replies: string[] = [];
      ws.on("message", (d: Buffer) => replies.push(d.toString()));
      await new Promise((r) => ws.on("open", r));
      const closed = new Promise<number>((r) => ws.on("close", (code: number) => r(code)));
      ws.send(text);
      expect(await closed).toBe(1006);
      expect(replies).toEqual([]);
    }
    admin.close();
  });

  it("terminates a refused socket at once: a correct auth and a command sent after the refusal are not handled", async () => {
    const world = new LiveWorld(smallConfig(), null);
    const dir = tmp();
    let paused = 0;
    const admin = startAdmin("127.0.0.1", 62542, "tok", world, dir, dir, {}, { pause() { paused++; }, resume() {}, paused: () => false, saveNow: async () => "", listSaves: () => [], loadSave: async () => "", stop() {}, blankName: async () => 0, renameName: async () => 0, reset: async () => "" });
    for (const first of [JSON.stringify({ t: "auth", token: "wrong" }), "null", "{bad"]) {
      const ws = new WebSocket("ws://127.0.0.1:62542/");
      const replies: string[] = [];
      ws.on("message", (d: Buffer) => replies.push(d.toString()));
      await new Promise((r) => ws.on("open", r));
      const closed = new Promise<number>((r) => ws.on("close", (code: number) => r(code)));
      ws.send(first);
      ws.send(JSON.stringify({ t: "auth", token: "tok" }));
      ws.send(JSON.stringify({ t: "pause" }));
      await closed;
      expect(paused).toBe(0); // first, so the old code is red on the command that ran, not only on the close code
      expect(replies).toEqual([]);
    }
    admin.close();
  });
});

describe("admin blank-name", () => {
  it("clears a visitor's name from every family that carries it, starters and other names untouched; a bad name is refused", async () => {
    const dir = tmp();
    const world = new LiveWorld(smallConfig(), null);
    const add = (name: string, copies: number): number[] => {
      const f = loadFounders(new URL("../../src/typescript/public/live-founders.json", import.meta.url).pathname)[0]!;
      const r = world.addCreatures({ plan: f.plan, genome: f.genome, birth: { energy: 150, cost: 70, cooldown: 10 }, name, hue: 10, copies });
      if (!("ids" in r)) throw new Error(r.reason);
      return r.ids;
    };
    const rude = add("Rude", 3);
    const kind = add("Kind", 1);
    const admin = startAdmin("127.0.0.1", 62521, "tok", world, dir, dir, {}, { pause() {}, resume() {}, paused: () => false, saveNow: async () => "", listSaves: () => [], loadSave: async () => "", stop() {}, blankName: async (n) => world.blankName(n), renameName: async (a, b, f) => world.renameName(a, b, f), reset: async () => "" });
    const ws = new WebSocket("ws://127.0.0.1:62521/");
    const replies: { t: string; message?: string }[] = [];
    ws.on("message", (d: Buffer) => replies.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ t: "auth", token: "tok" }));
    ws.send(JSON.stringify({ t: "blank-name", name: "not ok!" }));
    ws.send(JSON.stringify({ t: "blank-name", name: "Rude" }));
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    expect(replies[1]).toMatchObject({ t: "error", message: expect.stringMatching(/letters or digits/) });
    expect(replies[2]).toEqual({ t: "blanked", message: "cleared the name from 3 families" });
    for (const id of rude) expect(wireName(world.eco.lineageName(id))).toEqual({ name: "", starter: false });
    expect(world.eco.lineageName(kind[0]!)).toBe("Kind");
    const restored = new LiveWorld(smallConfig(), null);
    restored.restoreState(JSON.parse(JSON.stringify(world.saveState())));
    expect(wireName(restored.eco.lineageName(rude[0]!)).name).toBe(""); // a save keeps it blank
    ws.send(JSON.stringify({ t: "rename", name: "Kind", to: "Gentle" }));
    ws.send(JSON.stringify({ t: "rename", name: "Kind", to: "no way" }));
    await vi.waitFor(() => expect(replies).toHaveLength(5));
    expect(replies.slice(3).find((r) => r.t === "renamed")).toEqual({ t: "renamed", message: "renamed 1 family" });
    expect(replies.slice(3).find((r) => r.t === "error")).toBeDefined(); // the bad name, answered at once
    expect(world.eco.lineageName(kind[0]!)).toBe("Gentle");
    ws.close();
    admin.close();
  });
});

describe("slow readers", () => {
  const state = (): ClientState => ({ alive: true, lastMessageAt: 0, overSince: 0, windowAt: 0, windowCount: 0 });

  // A server socket whose peer never reads, filled with 256 kB frames until its queue passes `bytes`.
  async function slowClient(port: number, bytes: number) {
    const http = createServer();
    const wss = new WebSocketServer({ server: http });
    const server = new Promise<{ bufferedAmount: number; send(d: Buffer): void }>((r) => wss.on("connection", r));
    await new Promise<void>((r) => http.listen(port, "127.0.0.1", r));
    const raw = net.connect(port, "127.0.0.1");
    raw.write("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
    raw.pause();
    const ws = await server;
    for (let i = 0; i < 2000 && ws.bufferedAmount <= bytes; i++) ws.send(Buffer.alloc(256 * 1024));
    return { ws, done: () => { raw.destroy(); wss.close(); http.close(); } };
  }

  it("drops a client whose queue passes the hard cap", async () => {
    const { ws, done } = await slowClient(62518, LIMITS.hardBufferedBytes);
    expect(ws.bufferedAmount).toBeGreaterThan(LIMITS.hardBufferedBytes);
    expect(dropReason(ws.bufferedAmount, state(), 1000, LIMITS)).toMatch(/hard cap/);
    done();
  });

  it("drops a client held above the frame-skip level for more than 10 s, not before", async () => {
    const { ws, done } = await slowClient(62519, LIMITS.maxBufferedBytes);
    expect(ws.bufferedAmount).toBeGreaterThan(LIMITS.maxBufferedBytes);
    expect(ws.bufferedAmount).toBeLessThan(LIMITS.hardBufferedBytes);
    const c = state();
    c.lastMessageAt = 1000;
    expect(dropReason(ws.bufferedAmount, c, 1000, LIMITS)).toBeNull();
    expect(dropReason(ws.bufferedAmount, c, 1000 + LIMITS.slowDropMs - 1000, LIMITS)).toBeNull();
    expect(dropReason(ws.bufferedAmount, c, 1000 + LIMITS.slowDropMs + 1000, LIMITS)).toMatch(/too long/);
    done();
  });

  it("forgives a client that drains below the frame-skip level", () => {
    const c = state();
    c.lastMessageAt = 1000;
    dropReason(LIMITS.maxBufferedBytes + 1, c, 1000, LIMITS);
    expect(dropReason(0, c, 2000, LIMITS)).toBeNull();
    expect(c.overSince).toBe(0);
  });

  it("takes its thresholds from the limits it is given: hard cap, idle and slow drop at small values", () => {
    const small = { ...LIMITS, maxBufferedBytes: 100, hardBufferedBytes: 200, slowDropMs: 500, idleDropMs: 1000 };
    expect(dropReason(300, state(), 0, small)).toMatch(/hard cap/);
    const c = state();
    expect(dropReason(150, c, 10, small)).toBeNull();
    expect(dropReason(150, c, 610, small)).toMatch(/too long/);
    const idle = state();
    expect(dropReason(0, idle, 900, small)).toBeNull();
    expect(dropReason(0, idle, 1100, small)).toBe("idle");
  });
});

describe("state directory", () => {
  it("is created with mode 700 when missing", () => {
    const dir = join(tmp(), "a", "state");
    new StateStore(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });
});
