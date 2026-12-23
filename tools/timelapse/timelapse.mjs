// Time-lapse capture of the Live world: one PNG every INTERVAL_S seconds into one folder per world (per reset), plus population.jsonl every POP_EVERY_S.
// Always on: a light websocket viewer (no browser) that reads hello and stats, detects resets and writes the population log.
// Chrome (one more viewer) runs only while frames are wanted: it is closed when a folder reaches its cap or the disk gets low, and started again for a new world.
// The light client also writes the state log (stateLog.mjs): creature frames, the item set, deaths and lineages, with its own cap, so a world can be redrawn long after the PNG cap.
// Run: nice -n 19 ionice -c3 chrt --idle 0 node tools/timelapse/timelapse.mjs [key=value ...]   (any parameter below can be overridden, e.g. framing=b interval=20 out=/path)
import { createRequire } from "node:module";
import { appendFileSync, closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FILE_RE, ItemTracker, PROTOCOL, RESYNC_MS, StateRecorder, StateWriter, itemsResyncDue } from "./stateLog.mjs";

// parameters
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const P = {
  out: resolve(HERE, "../../videos/timelapse"), // output folder, one subfolder per world (inside a git checkout, so it gets a .gitignore with *)
  server: "ws://127.0.0.1:8787", // the Live server (public port, loopback)
  socket: "", // Unix socket of the host proxy to the Live public port (the unit runs without network); when set it replaces `server`
  fwdPort: 8794, // with `socket`: loopback port of the forwarder from the unit's own network namespace to that socket
  socketDeadS: 180, // with `socket`: exit 1 after this many seconds in which every connect to the socket failed, so the unit's restart starts the proxy socket again
  pageServer: "", // server address the page connects to, default the same as `server` (a test hook)
  page: "", // folder of the built Live page (build-page.sh); default <REPO>/tools/timelapse/page
  pagePort: 8793, // loopback port of the tiny static server for the built page
  framing: "a", // a = whole map 3840x2400 before crop, b = 7680x4800, c = closer view
  interval: 20, // seconds between frames, aligned to the wall clock
  popEvery: 5, // seconds between population.jsonl lines, a divisor of interval
  capBytes: 50e9, // bytes of all files per world folder but the state log (frames stop a little before it, the logs stop at it) and Chrome closes ("first hours only")
  popCapBytes: 500e6, // population.jsonl bytes per world folder
  regionsCapBytes: 100e6, // regions.jsonl bytes per world folder
  regionRadiusFactor: 2.5, // a creature belongs to the nearest map region within this many times its seeding radius r, else "elsewhere" (seeded creatures stay within 0.6 r, the painted realm is about 2.2 r wide, 99% of living creatures are within 2.4 to 2.7 r)
  hueMatchDeg: 25, // a creature hue within this many degrees of a region hue counts for that hue's lineage, else "other"
  freeFloorBytes: 20e9, // frames stop when the disk has less free, and so does the state log
  stateEvery: 5, // seconds between creature records of the state log, aligned to the wall clock, 0 = none
  itemsEvery: 30, // seconds between item records (the changed slots) of the state log, at a creature record
  burstEvery: 1200, // seconds between bursts of 1 Hz creature records in the state log (smooth close-ups), 0 = none
  burstSeconds: 60, // length of each burst, 0 = none
  stateKeyEvery: 600, // seconds between full records in the state log (creatures and item set; differences in between)
  stateCapBytes: 30e9, // state log bytes per world folder, counted apart from capBytes
  stateFileBytes: 256e6, // a state log file rolls over to the next at this size
  stateMaxDeaths: 4096, // death events kept per state record, the rest are counted as dropped
  frames: 1, // 0 = no PNG frames and no Chrome, only the logs (a test hook)
  staleCaptures: 3, // same tick this many frame slots in a row = frozen, reload
  statsMaxAgeS: 15, // no stats for this long = link dead
  resetTickDrop: 100, // a tick this far below the last one = new world
  cropMarginCss: 8, // CSS px around the world rectangle
  chipInsetCss: 14, // the clock chip sits this many CSS px inside the top-right corner of the world rectangle (capture-only restyle)
  chromeRestartMin: 60, // minutes after which Chrome is closed and a fresh one started, right after a frame (its memory creeps up over hours), 0 = never
  pageWaitS: 6, // seconds a page that shows offline or loading gets to reconnect by itself before it is reloaded
  chromeCloseS: 20, // seconds a Chrome close may take before its process is killed (puppeteer waits for the exit without a bound)
  stallExitMin: 10, // minutes in the capturing state without a saved frame after which the script exits 1, so the unit restarts it (heals any hang); not counted while the server, the page's connection, a frozen tick, the cap or the version stop frames; 0 = never
  maxRunS: 0, // stop after this many seconds, 0 = run until killed
  chrome: "/usr/bin/google-chrome",
  extraCss: "", // file with CSS injected into the page after the hiding rules (a test hook)
  lna: 0, // 1 adds the Chrome flags that allow a public page to reach a local server (not needed for the local page)
};
for (const a of process.argv.slice(2)) { const i = a.indexOf("="); if (i > 0 && a.slice(0, i) in P) P[a.slice(0, i)] = typeof P[a.slice(0, i)] === "number" ? Number(a.slice(i + 1)) : a.slice(i + 1); else { console.error("unknown argument", a); process.exit(2); } }
const FRAMINGS = {
  // CSS viewport 1920 x 1200 at deviceScaleFactor dsf; the PNG is cropped to the world rectangle plus margin (and the clock chip)
  a: { w: 1920, h: 1200, dsf: 2, zoomIns: 0 },
  b: { w: 1920, h: 1200, dsf: 4, zoomIns: 0 },
  c: { w: 1920, h: 1200, dsf: 2, zoomIns: 3 }, // closer, centred on the hub (zoom step 1.6 each), not cropped
};
const F = FRAMINGS[P.framing];
if (!F) { console.error("framing must be a, b or c"); process.exit(2); }
const PAGE_DIR = resolve(P.page || join(HERE, "page"));
const OUT = resolve(P.out);
const MAX_TEXT = 512 * 1024; // the largest text message the light client parses
const MAX_BINARY = 4 * 1024 * 1024; // the largest message it accepts at all
const MAX_LINEAGES = 32; // per population line (the server sends at most 8)
const PING_EVERY_MS = 20_000; // the page's keep-alive text
const CHROME_ARGS = ["--js-flags=--max-old-space-size=2048", ...(P.lna ? ["--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessChecks,BlockInsecurePrivateNetworkRequests"] : [])];
// .ov-stack and .zoom are the released page up to 0.11, .zoom-keys, .ov-legend and .dock-toggle the page after it.
const HIDE_CSS = `.banner,.panel,.ov-stack,.zoom,.zoom-keys,.ov-legend,.dock-toggle,#emptyNote,#entry,#worldLoading,.entry-live,.info{display:none!important}
html,body{overflow:hidden!important;height:100%!important;margin:0!important}
.layout.live{position:fixed!important;inset:0!important;padding:0!important;margin:0!important;height:100vh!important;min-height:0!important}
.stage{position:fixed!important;inset:0!important}
.stage>canvas{border:0!important;border-radius:0!important}`;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".wasm": "application/wasm", ".ico": "image/x-icon" };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (s, n = 40) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, n) || "x";
const stamp = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
const log = (...a) => console.log(new Date().toISOString(), ...a);
const lastLogged = new Map(); // a message from the server cannot flood the journal: at most one line per key every 30 s
function logLimited(key, ...a) { const t = Date.now(); if (t - (lastLogged.get(key) ?? 0) < 30_000) return; lastLogged.set(key, t); log(...a); }
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
mkdirSync(OUT, { recursive: true });
if (!existsSync(join(OUT, ".gitignore"))) writeFileSync(join(OUT, ".gitignore"), "*\n"); // the output folder may sit inside a git checkout: keep frames out of git status

// Proxied mode: Chrome needs a TCP URL, so each loopback connection is piped to the proxy socket, bytes only (nothing parsed); the light client uses it too.
const MAX_FORWARDS = 4; // the light client, Chrome's page, and room for a reconnect overlapping the old connection
let socketOkAt = Date.now(), socketFailAt = 0; // the last connect to the proxy socket that worked, and the last that failed (socket missing: the proxy units failed or stopped)
if (P.socket) {
  const fwd = createNetServer((c) => {
    const u = connect(P.socket);
    const end = () => { c.destroy(); u.destroy(); };
    let up = false;
    u.once("connect", () => { up = true; socketOkAt = Date.now(); });
    u.once("error", () => { if (!up) socketFailAt = Date.now(); });
    for (const s of [c, u]) { s.on("error", end); s.on("close", end); s.setTimeout(60_000, end); } // the server sends stats every second and both clients ping every 20 s
    c.pipe(u); u.pipe(c); // pipe() pauses the reader when the writer is full, so each direction buffers at most about two stream buffers
  });
  fwd.maxConnections = MAX_FORWARDS;
  await new Promise((res, rej) => { fwd.once("error", rej); fwd.listen(P.fwdPort, "127.0.0.1", res); });
  fwd.on("error", (err) => logLimited("forwarder error", "forwarder error", String(err?.message ?? err).slice(0, 100)));
  P.server = `ws://127.0.0.1:${fwd.address().port}`;
}

// what the built page was built for (build-page.sh writes it)
let stampInfo = null;
try { stampInfo = JSON.parse(readFileSync(join(PAGE_DIR, "timelapse-build.json"), "utf8")); } catch {}
log("start", { framing: P.framing, interval: P.interval, popEvery: P.popEvery, out: OUT, server: P.server, socket: P.socket, page: PAGE_DIR, build: stampInfo });

// ---- light client: read-only viewer, no browser. Sends only the page's "ping" text, never a select or an add.
const { WebSocket } = createRequire(import.meta.url)("ws"); // from tools/timelapse/node_modules (npm ci)
let hello = null; // { version, serverVersion, mapName, mapVersion, width, height }
let stats = null, statsAt = 0; // latest stats, reduced to what is logged
let wantCreatures = false, lastCreatures = null; // the latest creature frame (binary type 1), only while Chrome runs
let link = null, failures = 0, linkTimer = null, pingTimer = null, lastMessage = 0, lastLinkLog = 0;
const retryDelayS = (n) => Math.min(30, 2 ** n) * (1 + 0.25 * Math.random()); // 1 s doubling to 30 s with jitter, like the page

function cleanHello(m) {
  const w = m?.world, mp = m?.map ?? {};
  if (num(m?.version) === null || num(w?.width) === null || num(w?.height) === null) return null;
  return { version: m.version, serverVersion: typeof m.serverVersion === "string" ? m.serverVersion.slice(0, 16) : "", mapName: typeof mp.name === "string" ? mp.name.slice(0, 40) : "", mapVersion: typeof mp.version === "string" ? mp.version.slice(0, 40) : "", width: w.width, height: w.height, dt: num(m.dt), itemSlots: num(m.itemSlots), radius: num(m.radius), itemRadius: num(m.itemRadius), fullEnergy: num(m.fullEnergy) };
}
function cleanStats(m) {
  const tick = num(m?.tick), population = num(m?.population);
  if (tick === null || population === null) return null;
  const raw = Array.isArray(m.lineages) ? m.lineages.slice(0, MAX_LINEAGES) : [];
  const lineages = raw.map((l) => ({ founder: num(l?.founder) ?? -1, name: typeof l?.name === "string" ? safe(l.name, 24) : "", count: num(l?.count) ?? 0, hue: num(l?.hue) ?? -1, starter: l?.starter === true }));
  const founders = raw.map((l) => (Array.isArray(l?.founders) ? l.founders.slice(0, 32).filter((f) => num(f) !== null) : [])); // for the state log only (population.jsonl lines stay as they were)
  const se = m.season, season = num(se?.yearMinutes) > 0 && num(se?.winterFood) !== null ? { yearMinutes: se.yearMinutes, winterFood: se.winterFood } : null;
  return { tick, simSeconds: num(m.simSeconds) ?? 0, population, lineages, founders, season };
}
const items = new ItemTracker(P.stateMaxDeaths); // the item set and deaths from ITEMS and DELTA, for the state log; at most 2^18 slots
let recorder = null; // the state log of the current world folder
function onLinkMessage(data, isBinary) {
  lastMessage = Date.now();
  if (isBinary) {
    try {
      const type = data[0];
      if (type === 1) { if (wantCreatures && data.length > 9) lastCreatures = data; recordState(data); } // the latest creature frame is kept only while frames are captured (regions.jsonl)
      else if (type === 2) { if (!items.full(data)) { logLimited("bad items", "item set refused:", items.error); itemsResync(true); } }
      else if (type === 5) { if (!items.delta(data)) { logLimited("bad delta", "item changes refused:", items.error); itemsResync(true); } }
    } catch (err) { logLimited("bad binary", "bad binary message", String(err?.message ?? err).slice(0, 100)); }
    return;
  }
  try {
    if (data.length > MAX_TEXT) return;
    const m = JSON.parse(data.toString());
    if (m?.t === "hello") {
      const h = cleanHello(m);
      if (h) { hello = h; helloAt = Date.now(); failures = 0; items.reset(); log("hello", h); }
    } else if (m?.t === "stats") {
      const s = cleanStats(m);
      if (s) { stats = s; statsAt = Date.now(); }
    } else if (m?.t === "busy") logLimited("busy", "server says busy (viewer limit)");
  } catch (err) { logLimited("bad message", "bad message", String(err?.message ?? err).slice(0, 100)); }
}
// The item set refused, or missing for a minute: reconnect, so the server sends a full set (as the page does, live/connection.ts). At most once a minute, whatever the server sends,
// and only while a state log records it (not paused for another protocol).
let itemsResyncAt = 0, helloAt = 0;
function itemsResync(refused) {
  const s = { on: !!recorder && hello?.version === PROTOCOL, open: link?.readyState === WebSocket.OPEN, valid: items.valid, invalidSince: items.invalidSince, lastResyncAt: itemsResyncAt, helloAt, refused };
  if (!itemsResyncDue(s, Date.now())) return;
  itemsResyncAt = Date.now(); log("item set unknown, reconnecting for a full set");
  const ws = link; link = null; try { ws.terminate(); } catch {} scheduleLink("item resync");
}
// A creature frame for the state log, with the stats it needs (the recorder keeps one per stateEvery slot and refuses a frame whose length or count is wrong)
let stateLogged = "";
function recordState(buf) {
  if (!recorder || !hello || !stats || buf.length < 9 || Date.now() - statsAt > P.statsMaxAgeS * 1000) return;
  if (hello.version !== PROTOCOL) { recorder.paused = `server protocol ${hello.version}, the format stores ${PROTOCOL}`; logLimited("state protocol", "state log paused:", recorder.paused); return; }
  recorder.paused = "";
  const tick = buf.readUInt32LE(1), dTick = tick - stats.tick;
  const simSeconds = hello.dt > 0 && Math.abs(dTick) < 1e5 ? stats.simSeconds + dTick * hello.dt : stats.simSeconds;
  const lineages = stats.lineages.map((l, i) => ({ ...l, founders: stats.founders[i] }));
  const r = recorder.creatures(buf, Date.now(), { simSeconds, population: stats.population, season: stats.season, lineages });
  if (r === -1) logLimited("bad frame", "creature frame refused (length or count)");
  else if (r === -2) logLimited("state record failed", "state record failed:", recorder.error);
  const st = recorder.writer.state;
  if (st !== stateLogged) { stateLogged = st; log("state log", st, recorder.writer.error || "", Math.round(recorder.writer.bytes / 1e6), "MB"); }
}
function connectLink() {
  clearTimeout(linkTimer);
  let ws;
  try { ws = new WebSocket(P.server, { maxPayload: MAX_BINARY, perMessageDeflate: false, handshakeTimeout: 10_000 }); } catch (err) { return scheduleLink(String(err?.message ?? err)); }
  link = ws; lastMessage = Date.now();
  ws.on("message", onLinkMessage);
  ws.on("error", (err) => { if (Date.now() - lastLinkLog > 30_000) { lastLinkLog = Date.now(); log("link error", String(err?.message ?? err).slice(0, 100)); } });
  ws.on("close", () => { if (link === ws) { link = null; scheduleLink("closed"); } });
}
function scheduleLink(why) {
  if (linkTimer) return;
  const wait = retryDelayS(failures++);
  if (failures <= 3 || failures % 10 === 0) log("link down", why, "retry in", wait.toFixed(1), "s");
  linkTimer = setTimeout(() => { linkTimer = null; connectLink(); }, wait * 1000);
}
pingTimer = setInterval(() => {
  try {
    if (link?.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastMessage > 15_000) { const ws = link; link = null; ws.terminate(); scheduleLink("stale"); return; }
    link.send("ping");
  } catch {}
}, PING_EVERY_MS);
connectLink();

// ---- world folders
let world = null; // { id, dir, bytes, frames, popBytes, lastTick, capped, staleN, lastCapturedTick, size }
function worldId() { return [safe(hello?.mapName, 20), `${Math.round(hello?.width ?? 0)}x${Math.round(hello?.height ?? 0)}`, safe(hello?.mapVersion, 20)].join("-"); }
const folderBytes = (d) => { let n = 0; try { for (const e of readdirSync(d, { withFileTypes: true })) if (e.isFile() && !FILE_RE.test(e.name)) n += statSync(join(d, e.name)).size; } catch {} return n; }; // all files of a world folder but the state log (its own cap)
const tailLine = (f) => { try { const fd = openSync(f, "r"); try { const n = statSync(f).size, len = Math.min(n, 16384), b = Buffer.alloc(len); readSync(fd, b, 0, len, n - len); return b.toString().trimEnd().split("\n").pop(); } finally { closeSync(fd); } } catch { return null; } }; // the last line, from the last 16 kB (a population line is under 1 kB)
// The folder cap counts every file. Frames stop at capBytes minus the logs' own caps (at most a tenth of capBytes), so frames plus logs stay under capBytes; a log line is written only while the folder is under capBytes.
const frameCapBytes = () => P.capBytes - Math.min(P.popCapBytes + P.regionsCapBytes, 0.1 * P.capBytes);
const logRoom = () => world.capped && world.why === "disk-floor" ? false : world.bytes < P.capBytes;
function appendLog(file, line) { const n = Buffer.byteLength(line); if (!logRoom()) return false; appendFileSync(join(OUT, world.dir, file), line); world.bytes += n; return true; }
function startWorld(now) {
  const id = worldId();
  let dir = null;
  for (const d of readdirSync(OUT).sort().reverse()) if (d.startsWith(id + "_")) { dir = d; break; } // the newest folder of this world, so a script restart resumes it
  let bytes = 0, frames = 0, lastTick = -1, popBytes = 0, regionsBytes = 0, size = null;
  const recent = []; // bytes of the last frames, for the suspicious-frame check
  if (dir) {
    bytes = folderBytes(join(OUT, dir)); // what is on disk (frames, logs, leftovers), so a damaged frames.jsonl cannot hide bytes from the cap
    try { for (const l of readFileSync(join(OUT, dir, "frames.jsonl"), "utf8").split("\n")) if (l) { try { const r = JSON.parse(l); if (!Number.isFinite(r.bytes) || !Number.isFinite(r.tick)) continue; frames++; lastTick = r.tick; recent.push(r.bytes); if (recent.length > 21) recent.shift(); } catch {} } } catch {} // a torn line (crash mid-append) is skipped
    try { popBytes = statSync(join(OUT, dir, "population.jsonl")).size; } catch {}
    try { regionsBytes = statSync(join(OUT, dir, "regions.jsonl")).size; } catch {}
    try { size = JSON.parse(readFileSync(join(OUT, dir, "world.json"), "utf8")).size ?? null; } catch {}
    try { // the last logged population tick, when no frame was saved yet
      const pl = tailLine(join(OUT, dir, "population.jsonl"));
      if (pl) lastTick = Math.max(lastTick, JSON.parse(pl).tick);
    } catch {}
    if (lastTick > stats.tick + P.resetTickDrop) { dir = null; bytes = frames = popBytes = regionsBytes = 0; size = null; } // the tick is behind the saved folder: it was reset meanwhile
  }
  if (!dir) {
    dir = `${id}_${stamp(now).slice(0, 15)}z`;
    mkdirSync(join(OUT, dir), { recursive: true });
    writeFileSync(join(OUT, dir, "world.json"), JSON.stringify({ id, startedCapture: now.toISOString(), firstTick: stats.tick, simSeconds: stats.simSeconds, framing: P.framing, map: hello.mapName, mapVersion: hello.mapVersion, world: { width: hello.width, height: hello.height } }) + "\n");
  }
  world = { recent, id, dir, bytes, frames, popBytes, regionsBytes, lastTick: stats.tick, capped: false, staleN: 0, lastCapturedTick: -1, size };
  chromeFails = 0; chromeRetryAt = 0; // a new world starts Chrome at once, not after an old world's back-off
  loadRegions();
  if (regionInfo) { const f = join(OUT, dir, "world.json"); try { const j = JSON.parse(readFileSync(f, "utf8")); j.regions = regionInfo; j.regionsNote = "regions.jsonl m = flat matrix, rows: regions then elsewhere, columns: lineages of hues then other"; writeJsonAtomic(f, j); } catch {} }
  if (P.framing !== "c") patchWorldJson(dir, { camera: camera() }); // also a folder from before the state log, whose world.json has its size already
  openStateLog(id, dir);
  log("world folder", dir, { resumedBytes: bytes, resumedFrames: frames, stateBytes: recorder?.writer.bytes ?? null });
}
// A JSON file through a fresh temporary name and a rename, so a link planted at either name is replaced, never written through.
function writeJsonAtomic(f, j) {
  try { unlinkSync(f + ".tmp"); } catch {}
  writeFileSync(f + ".tmp", JSON.stringify(j) + "\n", { flag: "wx" }); renameSync(f + ".tmp", f);
}
// Adds the fields world.json lacks, keeping the rest.
function patchWorldJson(dir, fields) {
  const f = join(OUT, dir, "world.json");
  try {
    const j = JSON.parse(readFileSync(f, "utf8")), add = Object.entries(fields).filter(([k]) => !(k in j));
    if (!add.length) return;
    for (const [k, v] of add) j[k] = v;
    writeJsonAtomic(f, j);
  } catch (err) { log("world.json not updated", String(err?.message ?? err).slice(0, 100)); }
}
let stateOpenError = null; // the state log of this folder could not be opened: what status.json says instead
function openStateLog(id, dir) { // appends to the folder's state log, if there is one: the first header of this run says resumed, and the wall times show the gap
  recorder?.writer.close(); recorder = null; stateLogged = ""; stateOpenError = null;
  if (!(P.stateEvery > 0 || (P.burstEvery > 0 && P.burstSeconds > 0))) return;
  const header = { worldId: id, map: hello.mapName, mapVersion: hello.mapVersion, serverVersion: hello.serverVersion, world: { width: hello.width, height: hello.height }, dt: hello.dt, itemSlots: hello.itemSlots, radius: hello.radius, itemRadius: hello.itemRadius, fullEnergy: hello.fullEnergy, build: stampInfo, params: { stateEvery: P.stateEvery, itemsEvery: P.itemsEvery, burstEvery: P.burstEvery, burstSeconds: P.burstSeconds, stateKeyEvery: P.stateKeyEvery, framing: P.framing, interval: P.interval } };
  try { recorder = new StateRecorder(new StateWriter(join(OUT, dir), { capBytes: P.stateCapBytes, fileBytes: P.stateFileBytes, freeFloorBytes: P.freeFloorBytes, header }), items, { every: P.stateEvery, itemsEvery: P.itemsEvery, burstEvery: P.burstEvery, burstSeconds: P.burstSeconds, keyEvery: P.stateKeyEvery, resetTickDrop: P.resetTickDrop }); }
  catch (err) { const error = String(err?.message ?? err).slice(0, 100); log("state log not opened", error); stateOpenError = { state: "error", opened: false, error, startedAt: new Date().toISOString(), every: P.stateEvery, itemsEvery: P.itemsEvery, burstEvery: P.burstEvery, burstSeconds: P.burstSeconds }; }
}
function logPopulation(now) {
  if (world.popBytes >= P.popCapBytes) return;
  const lin = stats.lineages;
  const line = JSON.stringify({ time: now.toISOString(), tick: stats.tick, simSeconds: stats.simSeconds, population: stats.population, others: Math.max(0, stats.population - lin.reduce((a, l) => a + l.count, 0)), lineages: lin }) + "\n";
  if (appendLog("population.jsonl", line)) world.popBytes += Buffer.byteLength(line);
}


// ---- regions.jsonl: creatures per map region and hue bucket, one line per frame, from the viewer's creature frame (the page keeps its creature data in module scope, out of a script's reach)
let regionInfo = null; // { ids, x, y, r, hueIds, hues } from the map spec of the repo (regions with centre, radius and seeding hue)
function loadRegions() {
  regionInfo = null;
  try {
    const src = readFileSync(join(REPO, "src/typescript/src/sim/maps", safe(hello.mapName, 20) + ".ts"), "utf8");
    const a = src.indexOf('"regions": ['); if (a < 0) return;
    const b = src.indexOf("\n ]", a);
    const regs = JSON.parse(src.slice(a + 11, b + 3)).filter((g) => num(g?.x) !== null && num(g?.y) !== null && num(g?.r) !== null);
    if (!regs.length || regs.length > 16) return;
    const homes = regs.filter((g) => num(g.hue) !== null);
    regionInfo = { ids: regs.map((g) => safe(g.id, 16)), x: regs.map((g) => g.x), y: regs.map((g) => g.y), r: regs.map((g) => g.r), hueIds: homes.map((g) => safe(g.id, 16)), hues: homes.map((g) => g.hue) };
  } catch (err) { log("regions not read", String(err?.message ?? err).slice(0, 100)); }
}
// rows: the regions then "elsewhere"; columns: the seeding hues' lineages then "other"
function logRegions(now, tick) {
  if (!regionInfo || !lastCreatures || world.regionsBytes >= P.regionsCapBytes) return;
  const buf = lastCreatures, dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint32(5, true);
  if (count > 20_000 || buf.length !== 9 + count * 19) return;
  const R = regionInfo, nr = R.ids.length, nh = R.hues.length, m = new Array((nr + 1) * (nh + 1)).fill(0);
  for (let i = 0, o = 9; i < count; i++, o += 19) {
    const x = (dv.getUint16(o + 4, true) / 65535) * hello.width, y = (dv.getUint16(o + 6, true) / 65535) * hello.height, hue = (dv.getUint16(o + 13, true) / 65535) * 360;
    let row = nr, best = Infinity;
    for (let k = 0; k < nr; k++) { const d = Math.hypot(x - R.x[k], y - R.y[k]) / R.r[k]; if (d <= P.regionRadiusFactor && d < best) { best = d; row = k; } }
    let col = nh, bd = P.hueMatchDeg;
    for (let k = 0; k < nh; k++) { let d = Math.abs(hue - R.hues[k]) % 360; if (d > 180) d = 360 - d; if (d <= bd) { bd = d; col = k; } }
    m[row * (nh + 1) + col]++;
  }
  const line = JSON.stringify({ time: now.toISOString(), tick, creatureTick: dv.getUint32(1, true), n: count, m }) + "\n";
  if (appendLog("regions.jsonl", line)) world.regionsBytes += Buffer.byteLength(line);
}

// ---- Chrome: only while frames are wanted; serves the built page on loopback and views it as one more viewer
let puppeteer = null; // loaded when Chrome is first needed, so the always-on part stays small
let browser = null, page = null, httpd = null, chromeState = "off"; // off | starting | ready | closing
let crop = null, pageUrl = "";
function serveStatic() {
  return new Promise((res, rej) => {
    const s = createServer((req, rsp) => {
      try {
        const u = new URL(req.url ?? "/", "http://x");
        let p = normalize(decodeURIComponent(u.pathname)); if (p.endsWith(sep) || p.endsWith("/")) p += "index.html";
        const f = join(PAGE_DIR, p);
        if (req.method !== "GET" || !f.startsWith(PAGE_DIR + sep) || !existsSync(f) || !statSync(f).isFile()) { rsp.writeHead(404).end(); return; }
        rsp.writeHead(200, { "content-type": MIME[extname(f)] ?? "application/octet-stream" });
        createReadStream(f).on("error", () => rsp.destroy()).pipe(rsp);
      } catch { try { rsp.writeHead(400).end(); } catch {} }
    });
    s.once("error", rej);
    s.listen(P.pagePort, "127.0.0.1", () => res(s));
  });
}
let chromeUpAt = 0; // when the current Chrome became ready
let chromeFails = 0, chromeRetryAt = 0; // failed starts in a row, and when the next start may be tried
// closeChrome bumps the generation. A start or reload that finds another generation after an await was cancelled: it touches no global again, and a browser it launched itself it closes.
// While the generation is unchanged, browser, page and httpd are still the ones this start or reload works on.
let chromeGen = 0;
const closing = new Set(), launching = new Set(); // browser closes and launches still running: a start waits for both, so two Chromes never run at once
const cancelled = () => new Error("cancelled by a close");
const OWN_PGID = (() => { try { return Number(readFileSync("/proc/self/stat", "utf8").split(") ").pop().split(" ")[2]); } catch { return process.pid; } })();
function killChrome(b) { // Chrome's whole process group, as puppeteer does (it starts Chrome detached), else the main process; never group 0, 1 or our own
  const pid = b.process()?.pid;
  if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== OWN_PGID) { try { process.kill(-pid, "SIGKILL"); return; } catch {} }
  try { b.process()?.kill("SIGKILL"); } catch {}
}
function closeBrowser(b) { // puppeteer's close awaits Chrome's exit with no time bound: a Chrome stuck in shutdown is killed after chromeCloseS, so no wait on `closing` outlasts that (the kill also ends puppeteer's own wait)
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error("timeout")), P.chromeCloseS * 1000); });
  return Promise.race([Promise.resolve().then(() => b.close()), timeout]).catch((err) => { if (err?.message === "timeout") log("chrome close took over", P.chromeCloseS, "s, killing it"); killChrome(b); }).finally(() => clearTimeout(t));
}
async function launchChrome(catchUp = false) { // catchUp: take a frame as soon as the page is live, for the slot that passed meanwhile
  if (chromeState !== "off") return;
  chromeState = "starting";
  const gen = ++chromeGen, stale = () => gen !== chromeGen;
  let b = null;
  try {
    puppeteer ??= createRequire(import.meta.url)("puppeteer-core"); // from tools/timelapse/node_modules
    const s = await serveStatic();
    if (stale()) { s.close(); return; }
    httpd = s;
    pageUrl = `http://127.0.0.1:${P.pagePort}/live/index.html?server=${P.pageServer || P.server}`;
    while (closing.size || launching.size) { await Promise.allSettled([...closing, ...launching]); if (stale()) throw cancelled(); } // a cancelled launch adds its close before this loop looks again
    const lp = puppeteer.launch({ executablePath: P.chrome, headless: true, pipe: true, args: CHROME_ARGS }); // pipe: DevTools runs over inherited fds, no TCP port is opened
    launching.add(lp); try { b = await lp; } finally { launching.delete(lp); }
    if (stale()) throw cancelled();
    if (browser) { const old = browser; browser = page = null; void closeBrowser(old); } // backstop: a live browser is never dropped unclosed
    browser = b;
    b.on("disconnected", () => { if (browser !== b || chromeState === "closing") return; log("chrome disconnected"); browser = page = null; chromeState = "off"; wantCreatures = false; lastCreatures = null; closeServer(); });
    await loadPage(gen);
    if (stale()) return;
    wantCreatures = true; chromeUpAt = Date.now();
    log("chrome ready", { pid: b.process()?.pid });
    if (catchUp) await catchUpFrame(); // chromeState is still "starting": no slot frame can start meanwhile
    if (stale()) return;
    if (chromeState === "starting") chromeState = "ready";
    chromeFails = 0;
  } catch (err) {
    if (b && browser !== b) { const done = closeBrowser(b); closing.add(done); await done; closing.delete(done); } // launched but never handed over (closeChrome closes a handed-over one)
    if (stale()) return; // cancelled by closeChrome: not a failure
    chromeFails++; chromeRetryAt = Date.now() + Math.min(300, 5 * 2 ** chromeFails) * 1000; // a lasting cause (full /tmp, no server) retries at 10 s doubling to 5 min, not every step
    logLimited("chrome start failed", "chrome start failed", chromeFails, "in a row:", String(err?.message ?? err).slice(0, 200)); await closeChrome();
  }
}
function closeServer() { try { httpd?.close(); httpd?.closeAllConnections?.(); } catch {} httpd = null; }
async function relaunchChrome() { // a clean new Chrome; its profile in /tmp goes with the old one
  log("chrome relaunch after", Math.round((Date.now() - chromeUpAt) / 60000), "min");
  await closeChrome();
  await launchChrome(true);
}
async function reloadPage() { // page offline or loading, off the slot loop (the light client keeps logging): the page often reconnects by itself within seconds (the server drops a slow viewer), so wait a little, then reload; the frame follows as soon as the page is live
  chromeState = "starting";
  const gen = chromeGen, stale = () => gen !== chromeGen;
  try {
    for (let i = 0; i < P.pageWaitS && !(await pageShowsWorld()); i++) { await sleep(1000); if (stale()) return; }
    if (stale()) return;
    if (!(await pageShowsWorld())) { if (stale()) return; log("page still not live, reloading"); await loadPage(gen); }
    if (stale()) return;
    await catchUpFrame();
  } catch (err) { if (stale()) return; log("reload failed", String(err?.message ?? err).slice(0, 200)); await closeChrome(); return; }
  if (!stale() && chromeState === "starting") chromeState = "ready";
}
async function closeChrome() {
  const g = ++chromeGen; // cancels a start or reload in flight
  if (chromeState === "off" && !browser && !httpd) return;
  chromeState = "closing"; wantCreatures = false; lastCreatures = null;
  const b = browser, h = httpd; browser = page = null; httpd = null; crop = null; // this close owns these two; a newer start brings its own
  try { h?.close(); h?.closeAllConnections?.(); } catch {} // first, so a newer start can take the page port while the browser still closes
  const done = b ? closeBrowser(b) : Promise.resolve();
  closing.add(done); await done; closing.delete(done);
  if (g === chromeGen) chromeState = "off"; // overtaken (a newer close or start ran meanwhile): the state is theirs
  log("chrome closed");
}
async function loadPage(gen = chromeGen) { // throws when a close cancels it, before it touches page or crop again
  const live = () => { if (gen !== chromeGen) throw cancelled(); };
  if (!page || page.isClosed()) {
    const p = await browser.newPage(); live(); page = p;
    await page.setViewport({ width: F.w, height: F.h, deviceScaleFactor: F.dsf }); live();
    await page.evaluateOnNewDocument(() => { try { sessionStorage.setItem("evolve.live.entry", "1"); } catch {} }); live();
  }
  await page.goto(pageUrl, { waitUntil: "load", timeout: 60000 }); live();
  await page.addStyleTag({ content: HIDE_CSS + (P.extraCss ? readFileSync(P.extraCss, "utf8") : "") }); live();
  await page.waitForFunction(() => document.getElementById("chipText")?.textContent === "Live", { timeout: 60000 }); live();
  await sleep(3000); live(); // map picture and first reveal
  await page.evaluate((n) => { const $ = (i) => document.getElementById(i); $("zoomFit").click(); for (let i = 0; i < n; i++) $("zoomIn").click(); }, F.zoomIns); live();
  await sleep(2500); live(); // camera animation
  if (P.framing !== "c") { // the chip moves inside the world rectangle's top-right corner, an even inset from the top and right border lines
    const z = Math.min(F.w / hello.width, F.h / hello.height) * 0.96, ww = hello.width * z, wh = hello.height * z;
    const top = (F.h - wh) / 2 + P.chipInsetCss, right = (F.w - ww) / 2 + P.chipInsetCss;
    await page.addStyleTag({ content: `#timer{position:fixed!important;top:${top.toFixed(2)}px!important;right:${right.toFixed(2)}px!important;left:auto!important}` }); live();
  }
  const c = await computeCrop(); live();
  crop = c;
  log("page loaded", { crop });
}
// The world rectangle as the fitted camera puts it (camera.ts fitWorld: zoom = min(cw/W, ch/H) * 0.96, world centred) plus a margin, with the clock chip kept inside; whole CSS px, even device px.
async function computeCrop() {
  if (P.framing === "c") return { x: 0, y: 0, width: F.w, height: F.h };
  const chip = await page.evaluate(() => { const e = document.getElementById("timer"); const r = e && !e.hidden ? e.getBoundingClientRect() : null; return r ? { top: r.top, right: r.right, left: r.left } : null; });
  const z = Math.min(F.w / hello.width, F.h / hello.height) * 0.96;
  const ww = hello.width * z, wh = hello.height * z, x0 = (F.w - ww) / 2, y0 = (F.h - wh) / 2, m = P.cropMarginCss;
  let left = x0 - m, top = y0 - m, right = x0 + ww + m, bottom = y0 + wh + m;
  const c = chip ?? { top: 10, right: F.w - 55, left: F.w - 250 }; // chip not shown yet: its CSS place (ecosystem.css .timer)
  top = Math.min(top, c.top - 4); right = Math.max(right, c.right + 4); left = Math.min(left, c.left - 4);
  left = Math.max(0, Math.floor(left)); top = Math.max(0, Math.floor(top)); right = Math.min(F.w, Math.ceil(right)); bottom = Math.min(F.h, Math.ceil(bottom));
  let width = right - left, height = bottom - top;
  const even = (v) => (Math.round(v * F.dsf) % 2 === 0 ? v : v + 1);
  width = Math.min(even(width), F.w - left); height = Math.min(even(height), F.h - top);
  return { x: left, y: top, width, height };
}
// The fitted camera of framings a and b (the same fit as computeCrop): PNG pixel = ((origin + world * zoom) - crop corner) * dsf, per axis. Framing c is zoomed by the page, not recorded.
const camera = () => { if (P.framing === "c") return null; const z = Math.min(F.w / hello.width, F.h / hello.height) * 0.96; return { zoom: z, origin: [(F.w - hello.width * z) / 2, (F.h - hello.height * z) / 2], dsf: F.dsf, viewport: [F.w, F.h], note: "PNG px = ((origin + world units * zoom) - crop.x or crop.y) * dsf; zoom in CSS px per world unit" }; };
const pageShowsWorld = () => page.evaluate(() => document.getElementById("chipText")?.textContent === "Live" && document.getElementById("worldLoading")?.hidden === true).catch(() => false);
const pageState = () => page.evaluate(() => { const $ = (i) => document.getElementById(i); return { chip: $("chipText")?.textContent, offlineShown: $("offline")?.hidden === false, loadingShown: $("worldLoading")?.hidden === false, chipState: document.getElementById("chip")?.dataset?.state ?? null }; }).catch(() => null);
const median = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };
async function takeFrame(now, tick) {
  const png = Buffer.from(await page.screenshot({ type: "png", optimizeForSpeed: true, clip: crop }));
  const size = [crop.width * F.dsf, crop.height * F.dsf];
  if (world.recent.length >= 5 && png.length < median(world.recent) / 3) return { png, path: null, suspicious: true }; // a blank or offline page compresses far smaller
  if (world.size && (world.size[0] !== size[0] || world.size[1] !== size[1])) throw new Error(`frame size ${size} differs from this world's ${world.size}`);
  if (!world.size) { // the frame is kept when world.json cannot be written, and the next frame tries again
    const f = join(OUT, world.dir, "world.json");
    try { const j = JSON.parse(readFileSync(f, "utf8")); j.size = size; j.crop = crop; writeJsonAtomic(f, j); world.size = size; }
    catch (err) { logLimited("world.json", "world.json not updated with size and crop", String(err?.message ?? err).slice(0, 100)); }
  }
  const path = join(OUT, world.dir, `${stamp(now)}_t${String(tick).padStart(9, "0")}.png`);
  try { unlinkSync(path + ".tmp"); } catch {}
  writeFileSync(path + ".tmp", png, { flag: "wx" }); renameSync(path + ".tmp", path); // wx: a planted symlink at the temporary name fails the write instead of redirecting it; rename replaces a link at the frame name
  return { png, path };
}

// ---- status.json in the output folder: what the check script reads (it changes nothing)
let statusState = "starting", statusMsg = "";
function setStatus(state, msg = "") { statusState = state; statusMsg = msg; }
function writeStatus() {
  try {
    const f = join(OUT, "status.json");
    writeFileSync(f + ".tmp", JSON.stringify({ time: new Date().toISOString(), state: statusState, message: statusMsg, world: world?.dir ?? null, interval: P.interval, popEvery: P.popEvery, capBytes: P.capBytes, freeFloorBytes: P.freeFloorBytes, chrome: chromeState, pid: process.pid, stateLog: recorder?.status() ?? stateOpenError }) + "\n");
    renameSync(f + ".tmp", f);
  } catch {}
}
setInterval(writeStatus, 5000).unref();

// ---- the slot loop
let errorsInRow = 0;
let owedMs = null; // how long a frame has been owed (capturing), counted by the stall timer; null in states that expect none
const owe = (yes) => { owedMs = yes ? owedMs ?? 0 : null; };
async function step(now, withFrame) {
  const age = Date.now() - statsAt;
  if (!hello || !stats || age > P.statsMaxAgeS * 1000) { owe(false); setStatus("error", hello ? "no stats from the server for " + Math.round(age / 1000) + " s" : "no hello from the server yet"); if (Date.now() - lastLinkLog > 30_000) { lastLinkLog = Date.now(); log("no fresh stats", hello ? Math.round(age / 1000) + " s" : "no hello yet"); } return; }
  const tick = stats.tick, id = worldId();
  if (!world || id !== world.id || tick < world.lastTick - P.resetTickDrop) {
    log("new world", { id, tick, was: world?.id, lastTick: world?.lastTick });
    await closeChrome(); // a reset restarts Chrome for a clean page
    startWorld(now);
  }
  world.lastTick = tick;
  logPopulation(now);
  if (!P.frames) { owe(false); setStatus("logs-only", "PNG frames off (frames=0)"); return; }
  const versionOk = !stampInfo || stampInfo.protocol === hello.version;
  if (!versionOk) { owe(false); setStatus("error", "version mismatch: server protocol " + hello.version + ", built page " + stampInfo.protocol); if (Date.now() - lastLinkLog > 60_000) { lastLinkLog = Date.now(); log("VERSION MISMATCH: server protocol", hello.version, "built page", stampInfo.protocol, "(commit " + stampInfo.commit + "), no frames until the page is rebuilt with build-page.sh"); } await closeChrome(); return; }
  if (!existsSync(join(PAGE_DIR, "live/index.html"))) { owe(false); if (Date.now() - lastLinkLog > 60_000) { lastLinkLog = Date.now(); log("built page missing in", PAGE_DIR, "run build-page.sh"); } return; }
  const free = statfsSync(OUT); const freeBytes = free.bavail * free.bsize;
  if (!world.capped && freeBytes < P.freeFloorBytes) { log("free disk", Math.round(freeBytes / 1e6), "MB under the floor, frames stopped for", world.dir); world.capped = true; world.why = "disk-floor"; }
  if (!world.capped && world.bytes >= frameCapBytes()) { log("folder at cap", world.bytes, "B, frames stopped for", world.dir); world.capped = true; world.why = "cap"; }
  if (world.capped) { owe(false); setStatus(world.why === "cap" ? "capped" : "disk-floor", world.why === "cap" ? "folder reached the size cap, the state log goes on" : "free disk under the floor"); await closeChrome(); return; }
  if (chromeState === "off") { if (Date.now() >= chromeRetryAt) { setStatus("capturing", "starting Chrome"); void launchChrome(); owe(true); } else { owe(false); setStatus("error", "Chrome failed to start " + chromeFails + " times in a row"); } return; }
  setStatus("capturing"); owe(true);
  if (chromeState !== "ready" || !withFrame) return;
  if (!(await pageShowsWorld())) { log("WARNING page shows offline or loading at capture time, no frame yet, waiting for it", await pageState()); owe(false); setStatus("capturing", "page was offline or loading, reloaded"); void reloadPage(); return; }
  if (tick === world.lastCapturedTick) { // the server's tick did not move
    owe(false);
    if (++world.staleN >= P.staleCaptures) { log("frozen at tick", tick, "reloading"); world.staleN = 0; await loadPage(); try { link?.terminate(); } catch {} }
    return;
  }
  world.staleN = 0;
  if (!(await writeFrame(now, tick))) { await loadPage(); return; }
  if (P.chromeRestartMin && Date.now() - chromeUpAt >= P.chromeRestartMin * 60_000) void relaunchChrome(); // the 20 s until the next slot are used for it
}
// one frame of the live page at slot time `now`; false when it looked blank (not saved)
async function writeFrame(now, tick) {
  const t0 = Date.now();
  const { png, path, suspicious } = await takeFrame(now, tick);
  if (suspicious) { owe(false); log("WARNING suspicious frame", png.length, "B vs median", median(world.recent), "B, not saved, reloading"); return false; }
  world.recent.push(png.length); if (world.recent.length > 21) world.recent.shift();
  world.bytes += png.length; world.frames++; world.lastCapturedTick = tick; world.lastFrameAt = Date.now(); owedMs = 0;
  const ms = Date.now() - t0;
  try { logRegions(now, tick); } catch (err) { log("regions error", String(err?.message ?? err).slice(0, 100)); }
  appendLog("frames.jsonl", JSON.stringify({ time: now.toISOString(), tick, population: stats.population, bytes: png.length, ms }) + "\n");
  log("frame", path.split("/").pop(), png.length, "B", ms, "ms", "pop", stats.population, "folder", Math.round(world.bytes / 1e6), "MB");
  return true;
}
// After a relaunch or reload: the slot that passed meanwhile gets its frame as soon as the page is live (not when the previous frame is under half an interval old, or the tick did not move).
async function catchUpFrame() {
  if (!world || world.capped || !stats || Date.now() - statsAt > P.statsMaxAgeS * 1000) return;
  if (Date.now() - (world.lastFrameAt ?? 0) < P.interval * 500 || stats.tick === world.lastCapturedTick) return;
  if (!(await pageShowsWorld())) { log("catch-up frame skipped, page not live"); return; }
  await writeFrame(new Date(), stats.tick);
}

for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, async () => { log("signal", sig, "closing Chrome and exiting"); writeStatus(); await closeChrome(); process.exit(0); });
let stallTickAt = performance.now();
setInterval(async () => { // a timer, so a step stuck on an await is caught too. It adds at most 15 s per tick, and only while capturing with fresh stats, so a suspend, a stopped process or a clock jump does not count
  const t = performance.now(), dt = Math.min(t - stallTickAt, 15_000); stallTickAt = t;
  if (!P.stallExitMin || owedMs === null || statusState !== "capturing" || Date.now() - statsAt > P.statsMaxAgeS * 1000) return;
  owedMs += dt;
  if (owedMs < P.stallExitMin * 60_000) return;
  owedMs = null; log("no frame for", P.stallExitMin, "min while capturing, exiting so the unit restarts"); setStatus("error", "no frame for " + P.stallExitMin + " min while capturing, restarting"); writeStatus(); await closeChrome(); process.exit(1);
}, 10_000).unref();
const startedAt = Date.now();
for (;;) {
  try {
    const next = Math.ceil((Date.now() + 1) / (P.popEvery * 1000)) * P.popEvery * 1000;
    if (P.maxRunS && next - startedAt > P.maxRunS * 1000) break;
    await sleep(Math.max(0, next - Date.now()));
    itemsResync(false); // no full set for a minute (never sent, or refused while a resync was not allowed)
    if (stateOpenError && world && hello && stats && worldId() === world.id && stats.tick >= world.lastTick - P.resetTickDrop && Date.now() - Date.parse(stateOpenError.startedAt) >= RESYNC_MS) openStateLog(world.id, world.dir); // a failed open is tried again once a minute, never on a folder the server has already left (step() opens the new world's)
    if (P.socket && socketFailAt > socketOkAt && Date.now() - socketOkAt > P.socketDeadS * 1000 && link?.readyState !== WebSocket.OPEN) { // the proxy socket is gone (its units failed or stopped): exit, and the unit's restart starts the socket again through Requires=
      log("no working connect to the proxy socket for", Math.round((Date.now() - socketOkAt) / 1000), "s, exiting so the unit restarts with the socket"); setStatus("error", "proxy socket missing"); writeStatus(); await closeChrome(); process.exit(1);
    }
    await step(new Date(next), next % (P.interval * 1000) === 0);
    errorsInRow = 0;
  } catch (err) {
    errorsInRow++;
    log("error", String(err?.message ?? err).slice(0, 300), "in a row", errorsInRow); setStatus("error", String(err?.message ?? err).slice(0, 120));
    try { if (errorsInRow >= 2) { errorsInRow = 0; await closeChrome(); } } catch (e2) { log("recover failed", String(e2?.message ?? e2).slice(0, 200)); }
  }
}
writeStatus(); // keeps the last state (capped, disk-floor); a stale status.json tells the check the script is not running
clearInterval(pingTimer); clearTimeout(linkTimer);
try { link?.close(); } catch {}
await closeChrome();
log("done", { frames: world?.frames, bytes: world?.bytes });
process.exit(0);
