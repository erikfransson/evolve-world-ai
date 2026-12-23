import { DEFAULT_ECO_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";
import type { EcoConfig } from "../../src/typescript/src/sim/ecoConfig.ts";
import { itemsPerDensity } from "../../src/typescript/src/sim/config.ts";
import { MAX_ITEM_SLOTS, creatureFrameBytes, itemsBytes } from "../../src/typescript/src/live/protocol.ts";
import { MAX_FOUNDERS } from "../../src/typescript/src/live/founders.ts";
import { LIVE_BIRTH, MAX_ADD_GENOME, MAX_COPIES } from "../../src/typescript/src/live/add.ts";

// Also the admin's upper limit (tunables.ts) and a fresh world's cap (Erik, 2026-11-09: no real cap, 12000, the world runs slower past
// what one core keeps up with: advance runs what a slice allows and drops what is owed past maxCatchUpS). Cost per creature is flat to about 11.9k (liveBench): a tick at 12000 is about 29 ms
// on a quiet host, about 1.1x of the 3x target. A frame there is 228 kB, so room() admits about 9 viewers (23 at 5000, docs/live-plan.md).
// Food holds a mixed world near 3500-4700 with booms to about 8000, so the cap is rarely reached. Memory and saves are bounded by
// MAX_LIVE_WEIGHTS below, not by this.
export const MAX_POPULATION = 12000;
// Brain weights the living world may hold: the 5000 creatures of the largest add brain the memory, save and restore limits were sized
// for on 2026-11-05 (5000 x MAX_ADD_GENOME 7538 = 37.69 M, under ecoState MAX_GENOME_FLOATS 40 M). Measured there, items at the admin's
// largest caps, under MemoryMax=2200M and --max-old-space-size=1536, peak RSS write / start / admin load:
// 4955 creatures of the largest add brain, 37.4 M weights: 208 MB JSON (152 MB gzipped, LIMITS.maxSaveJsonBytes 260 MB), 1389 / 1357 / 1785 MB.
// 4970 founder copies, 11.0 M weights: 67 MB JSON, 410 / 473 / 592 MB (2 GB scope).
// 12000 of the largest brains would be 90 M weights, about 490 MB of JSON and 4 GB RSS, past all of them. The six shipped founders
// (880 to 4506 weights, 1603 on average) put 12000 creatures near 19 M; 12000 Oracles (4506) would wait at about 8200.
// The unit has MemoryMax=2800M, above the heap caps together (main 1536 + save worker 768 + about 120 MB of WASM and code), so a
// runaway worker meets its own heap limit before the cgroup OOM killer. Measured without helper threads (HELPER_THREADS 0): helpers
// keep their own copies of the brains, so measure again under MemoryMax before setting LIVE_THREADS.
// Births wait WEIGHT_RESERVE short of it, as at the birth reserve, so visitors' adds still fit; adds past it are refused.
export const MAX_LIVE_WEIGHTS = 5000 * MAX_ADD_GENOME;
export const WEIGHT_RESERVE = 100 * MAX_ADD_GENOME; // 100 of the largest brains an add allows, the birth reserve's 100 places
export const BIRTH_WEIGHT_CAP = MAX_LIVE_WEIGHTS - WEIGHT_RESERVE - MAX_ADD_GENOME; // a birth adds at most one child of MAX_ADD_GENOME (structural mutation keeps the plan ranges, within the add limits)

// The one world this server runs: The Six Realms map "clock" (src/sim/maps/clock.ts) with the Ecosystem rules, collision damage on.
// The admin channel (admin.ts) edits this object in place for the settings the engine reads every tick.
// Food values from the launch plan (docs/status.md A5): food worth 50, slow regrowth, a fairly high cap, scarce poison.
export const liveConfig: EcoConfig = structuredClone(DEFAULT_ECO_CONFIG);
liveConfig.seed = 1;
liveConfig.world.map = "clock";
liveConfig.world.width = 60000;
liveConfig.world.height = 37500;
liveConfig.world.foodEnergy = 50;
liveConfig.world.poisonDamage = 50; // a bite costs one food's worth, not the life (POISON_LETHAL is 100); see docs/tuning-notes.md
liveConfig.world.poisonDensity = 0.0144; // start counts stay at or below the caps (foodDensity 0.5 is 112 500 items)
liveConfig.eco.initialPopulation = 0; // a fresh world is seeded with the founders file instead (founders.ts)
// Erik 2026-11-12: at 0.66 and 0.00285 the population mean was about 5,600 with peaks near 7,600; with these (on Live since that morning) about 3,700 with peaks near 5,300. Regrowth sets the population, the cap hardly binds.
liveConfig.eco.foodRegrow = 0.0020;
liveConfig.eco.foodMaxDensity = 0.50; // the item slots leave the admin room up to 0.95 (itemHeadroom, CAP_LIMITS)
liveConfig.eco.poisonRegrow = 0.0003;
liveConfig.eco.poisonMaxDensity = 0.0144; // Erik 2026-11-13: the Blight a lot more poison, the realms a trace, the wastes a little more; most of it lands in the Blight (map weights)
liveConfig.eco.collisionDamage = true;
liveConfig.eco.killEnergy = 5; // a kill also gives this much energy, on top of the loser's (Erik, 2026-10-17: at 25 the Juggernaut took over, tuning-notes)
liveConfig.creature.neuronCost = 0.0025; // half-price brains and eyes (Ecosystem 0.005 and 0.02) so all three founders can last (Erik, 2026-10-29, docs/tuning-notes.md)
liveConfig.creature.rayCost = 0.01;
liveConfig.creature.thrustCost = 3; // the Ecosystem has 4, where standing still and spinning paid better than moving (Erik, 2026-12-23, docs/tuning-notes.md)
liveConfig.eco.maxPopulation = MAX_POPULATION; // bounds the frame size; room() admits fewer viewers as frames grow, so the upload budget holds
// Off (Erik, 2026-11-11: less food instead, see foodMaxDensity). The admin can set 1 to 100: a creature at that many times its own birth energy
// stops eating until it spends some, made for a world held at its cap where nobody starved (2026-11-10 production: 4900 for a day, one
// creature at 88632 energy with birth at 474; docs/tuning-notes.md).
export const ENERGY_CAP = 0;
liveConfig.eco.energyCap = ENERGY_CAP;
liveConfig.eco.birthReserve = 100; // births stop 100 below the cap, so visitors can still add (insertCreature fills to maxPopulation)
liveConfig.eco.seasons = true;
liveConfig.eco.yearMinutes = 60;
liveConfig.eco.winterFood = 0.4;
liveConfig.eco.birthEnergyRange = [...LIVE_BIRTH.energy]; // wider than the Ecosystem's, for visitors' adds and their descendants' drift
liveConfig.eco.birthCostRange = [...LIVE_BIRTH.cost];
liveConfig.eco.birthCooldownRange = [...LIVE_BIRTH.cooldown];
liveConfig.eco.thinkEvery = 1; // 2 makes a tick about 1.5x cheaper (each creature senses and thinks every other tick) but raises churn 1.5-1.9x in 600 s runs (docs/perf-explore/think2.md); Erik decides
liveConfig.eco.hueDrift = 0.25; // degrees (Ecosystem 8): families keep their realm colour for hundreds of generations, so the view reads as lineages (Erik, 2026-11-09; was 3, then 0.75, then 0.25 after about 30 generations per sim hour were measured)

// A fresh world gets this many copies of each founder in the founders file, at random open spots; an admin reset may ask for more,
// up to the room below the birth reserve (seedRoom).
export const SEED_COPIES = 10;
export const seedRoom = (eco: { maxPopulation: number; birthReserve: number }): number => eco.maxPopulation - eco.birthReserve;
export const mostCopies = (founders: number, eco: { maxPopulation: number; birthReserve: number }): number => Math.floor(seedRoom(eco) / Math.max(1, founders));
export const MAX_SEED_FOUNDERS = MAX_FOUNDERS; // the same bound as the pages (live/founders.ts)
// Founder pools (server/founder-pools.json, server only, so the pages never download them): trained variants of each founder that a fresh
// world's copies are drawn from instead of clones.
export const MAX_POOL = 30; // variants per founder
export const MAX_POOL_WEIGHTS = 400_000; // in the whole pools file: 30 variants of the 4506-weight Oracle are 135 000
export const MAX_POOLS_FILE_BYTES = 4 * 1024 * 1024; // 400 000 weights at 3 decimals are about 3 MB
export const MAX_FOUNDERS_FILE_BYTES = 512 * 1024; // 3 trained founders are 51 kB; 8 of the largest genomes an add allows (7538 weights, about 60 kB each) fit

// Item slots are fixed when a world is built, so it is built with room for admin to raise the food and poison caps (densities).
// Up to ITEM_HEADROOM where that fits (small worlds); else the slots are held to ITEM_SLOT_SHARE of the wire's MAX_ITEM_SLOTS:
// poison gets POISON_ROOM times its cap (at most its ITEM_HEADROOM), food the rest, never below the caps in force.
// The Six Realms (225 000 items per density unit) does not fit it: see CAP_LIMITS.
// Measured at about 1000 creatures on the old 17000 x 10600 world: caps 3 and 1 cost 20 MB more RSS at a save than 0.7 and 0.1.
export const ITEM_HEADROOM = { foodMaxDensity: 3, poisonMaxDensity: 1 };
export const ITEM_SLOT_SHARE = 0.9;
export const POISON_ROOM = 5;
type Caps = { foodMaxDensity: number; poisonMaxDensity: number };

// The caps a world is built with (its item slots), for its size and the caps in force. Throws when the caps alone pass the slot budget.
export function itemHeadroom(world: { width: number; height: number }, caps: Caps): Caps {
  const perDensity = itemsPerDensity({ world } as Parameters<typeof itemsPerDensity>[0]);
  const room = (ITEM_SLOT_SHARE * MAX_ITEM_SLOTS) / perDensity; // density units of slots in all
  const fixed = { foodMaxDensity: Math.max(caps.foodMaxDensity, ITEM_HEADROOM.foodMaxDensity), poisonMaxDensity: Math.max(caps.poisonMaxDensity, ITEM_HEADROOM.poisonMaxDensity) };
  if (fixed.foodMaxDensity + fixed.poisonMaxDensity <= room) return fixed;
  if (caps.foodMaxDensity + caps.poisonMaxDensity > room) throw new Error(`food and poison caps ${caps.foodMaxDensity} and ${caps.poisonMaxDensity} need more item slots than the wire carries (${Math.floor(room * 100) / 100} density units at ${size(world)})`);
  const poison = Math.max(caps.poisonMaxDensity, Math.floor(Math.min(ITEM_HEADROOM.poisonMaxDensity, POISON_ROOM * caps.poisonMaxDensity, room - caps.foodMaxDensity) * 1000) / 1000); // whole thousandths, so the slots stay under the share
  const food = Math.max(caps.foodMaxDensity, Math.min(ITEM_HEADROOM.foodMaxDensity, Math.floor((room - poison) * 20) / 20));
  return { foodMaxDensity: food, poisonMaxDensity: poison };
}
const size = (w: { width: number; height: number }): string => `${w.width} x ${w.height}`;

// The admin's upper limits for the caps of the configured world (tunables.ts); retune also refuses caps past the slots a world has.
export const CAP_LIMITS = itemHeadroom(liveConfig.world, liveConfig.eco);

// Settings of the server rather than the engine, changed from the admin page (tunables.ts).
export const LIVE = {
  speed: 3, // target simulated seconds per real second; a tick costs about 7-16 ms at 1500-2200 creatures, so 4x would not keep up on one idle core
  reseed: 0, // 1: an extinct world starts over with a new seed; 0 (Erik's choice): it stays empty until visitors add creatures
  // Visitor adds ("Add your creature"), all admin-tunable as "add.<field>" (tunables.ts); adds.ts enforces them.
  add: {
    perWindow: 150, // creatures added by all visitors together per window (Erik): fifteen full adds every 5 minutes; added creatures count against maxPopulation
    windowS: 300,
    maxCopies: MAX_COPIES, // copies per add (10); each copy is one insert and one free-spot search of at most 40 tries
    perVisitor: 90, // creatures per visitor per window, nine full adds: per address with trustForwardedFor (then at least 60 of perWindow stay for others), else per connection, where one client with two connections can take the whole window
    burst: 3, // adds a connection may send back to back (three full adds without waiting), then one per socketEveryS
    socketEveryS: 10, // one add per this many seconds on one connection after the burst; faster is refused with retryS, and 3 strikes (one back per minute) cut the connection
    minSpeed: 0.5, // simulated seconds per real second: below this the world counts as busy and adds wait
    startEnergy: 300, // energy an added creature starts with (the visitor never sets it)
    birthHoldS: 60, // simulated seconds after insertion before an added creature may first give birth; its children start without it
  },
};
// Per-visitor limits key on the address the tunnel puts in X-Forwarded-For. Tailscale Funnel (serve proxy mode) sets that header,
// overwriting any the visitor sent, to the address its ingress saw (ipn/ipnlocal/serve.go, addProxyForwardedHeaders).
// Off until checked with a real request through the tunnel (Erik's rule); LIVE_TRUST_FORWARDED=1 turns it on. Off, only the global caps apply.
export const TRUST_FORWARDED = process.env.LIVE_TRUST_FORWARDED === "1";
// Helper threads that sense and think (createNodeThinkPool); fixed for the process, LIVE_THREADS overrides. They inherit the unit's idle scheduling.
// None by default: under SCHED_IDLE on a busy host the server gets about one core whatever the thread count, and helpers cost 2.3x the CPU
// per tick (1190 creatures: 92 ticks/s on one thread, 53 with 6 helpers; 8.8 against 20.3 CPU ms per tick, review 2026-10-11).
export const HELPER_THREADS = 0;

export const LIMITS = {
  maxViewers: 100,
  maxViewersPerVisitor: 20, // open viewers per address (X-Forwarded-For, only with LIVE_TRUST_FORWARDED=1); the 21st gets "busy"; a household or office behind one address shares it
  maxSendBytesPerSecond: 3_000_000, // total upload budget, the home uplink is the limit; viewers get fewer frames, and none join past the slowest rate (budget.ts)
  connectBytesPerSecond: 300_000, // of the budget: catch-up frames for viewers that just connected, skipped when used up
  // The connect allowance holds this much at once: the largest full item set any world can have (all of the wire's MAX_ITEM_SLOTS in use)
  // plus a creature frame at MAX_POPULATION, about 1.34 MB (1.21 MB at 5000), so a new viewer always gets its set from it, after a reseed or a load too.
  // At the 300 kB burst that went with the rate, the first map's sets (up to about 1 MB) all came out of the frame budget's resync share.
  connectBurstBytes: itemsBytes(MAX_ITEM_SLOTS, MAX_ITEM_SLOTS) + creatureFrameBytes(MAX_POPULATION),
  maxTickFailures: 50, // consecutive failed ticks before the server exits (code 1) for systemd to restart it from the last good save
  textBytesPerViewer: 2000, // of the budget, per viewer slot: stats (with lineages, records every few seconds), hello and pong
  detailBytesPerViewer: 3000, // of the budget, per viewer slot: the selected creature's details (about 2 kB/s) and its genome once
  detailBurstBytes: 17_000, // a viewer's detail allowance holds this much, room for the largest genome (15 kB) plus a detail
  selectsPerSecond: 2, // selection changes per viewer; more are ignored (and every message counts against maxClientMessagesPerSecond)
  selectBurst: 4,
  detailRefreshesPerSecond: 25, // senses of followed creatures for their rays and brain inputs, all viewers together: 5 viewers get 5 Hz, 100 share it
  recordsEveryS: 5, // the records ride along with every this many stats
  acceptsPerSecond: 10, // new viewers, for all callers together
  acceptBurst: 30,
  headersTimeoutMs: 10_000, // an http request (the WebSocket upgrade) must arrive within this
  statsGetsPerSecond: 5, // GET /stats (the landing page's numbers), all callers together; past it a 503
  statsGetBurst: 20,
  plainRequestsPerSecond: 5, // plain http requests other than GET /stats (all get a 426), all callers together; past it the socket is cut
  plainRequestBurst: 20,
  maxConnections: 300, // open sockets, upgraded viewers included (maxViewers 100 plus refused and half-open ones)
  socketIdleMs: 20_000, // a socket that sends nothing for this long is closed, also one that never sent a byte
  statsEveryMs: 1000,
  stateEveryMs: 4 * 60 * 60 * 1000,
  saveRetryMs: [15, 30, 60].map((m) => m * 60 * 1000), // waits before the retries of a periodic save that failed for a transient reason; the last repeats until one succeeds
  keepStateMs: 4 * 24 * 60 * 60 * 1000, // saves older than this are deleted, except the newest six (state.ts)
  maxStateDirBytes: 2e9, // no save is written while the state directory holds more than this
  maxStateBytes: 1e9, // saves and before-reset folders together: after each save and reset the oldest are deleted down to this (StateStore.prune)
  maxSaveJsonBytes: 260e6, // a save may be at most this much JSON (MAX_LIVE_WEIGHTS of the largest add brain: 210 MB); parsing runs in a worker with its own heap cap (saveParse.ts)
  maxCatchUpS: 1, // after a stall longer than this the clock resyncs instead of racing to catch up
  sliceMs: 15, // simulation work per event-loop turn, so sockets stay served
  maxBufferedBytes: 1_500_000, // a viewer with more queued than this is skipped for frames (slow link); above a join's full item set (about 1 MB at the largest caps of the first map, the Inland Sea)
  hardBufferedBytes: 2_000_000, // more than this queued: the client is dropped (100 viewers x 2 MB on top of the largest world's 1.8 GB admin load stays inside the unit's 2.8 GB)
  slowDropMs: 10_000, // a client above maxBufferedBytes for this long is dropped
  heartbeatMs: 30_000, // ws ping, a client that misses the pong is dropped
  idleDropMs: 60_000, // no message from the client for this long: dropped (the page pings every 20 s)
  maxClientMessagesPerSecond: 20,
  addAttemptsPerSecond: 2, // add messages parsed per second, all viewers together; past it they are refused unread
  addAttemptBurst: 5,
};

export const PORTS = { public: 8787, admin: 8788 };
export const HOST = "127.0.0.1";
