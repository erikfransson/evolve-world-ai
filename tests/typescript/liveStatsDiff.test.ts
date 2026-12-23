// @vitest-environment node
// Chronicle.observe with the floors in locals and direct field reads must give the same stats text as the plain pass written out here:
// every creature offered on every board, boardValue for the values, over a run with births, deaths, records and idle passes.
import { Chronicle, namedTop } from "../../server/src/chronicle.ts";
import { LiveWorld } from "../../server/src/liveWorld.ts";
import { boardValue } from "../../src/typescript/src/sim/leaderboard.ts";
import { HISTORY_FIELDS, LINEAGE_FIELDS, LINEAGE_TOP, MAX_GROUP_FOUNDERS, MAX_HISTORY, RECORD_BOARDS, pushLineageSample } from "../../src/typescript/src/live/protocol.ts";
import type { RecordBoard, Stats, WireLineage, WireRecord } from "../../src/typescript/src/live/protocol.ts";
import type { EcoCreature, Ecosystem } from "../../src/typescript/src/sim/ecosystem.ts";
import { DEFAULT_PREDATOR_CONFIG } from "../../src/typescript/src/sim/ecoConfig.ts";

// The pass before the tidy: observe as it was, with no floors, so every creature with a value is offered.
function plainObserve(c: Chronicle, eco: Ecosystem, stats: Stats, records: boolean, viewed: boolean): void {
  const self = c as any;
  if (self.watched !== eco) self.reset(eco);
  const t = eco.tick * eco.config.dt;
  const top = viewed || t >= self.nextLineage ? namedTop(eco, LINEAGE_TOP, self.groupIds) : [];
  const diedOut = eco.extinct && self.samples.length > 0 && self.samples[self.samples.length - 2] !== 0;
  if (t >= self.nextSample || diedOut) {
    self.nextSample = t + 20;
    stats.sample = [Math.round(t), eco.population, eco.food];
    self.samples.push(...stats.sample);
    if (self.samples.length > MAX_HISTORY * HISTORY_FIELDS) self.samples.splice(0, HISTORY_FIELDS);
    self.historyJson = null;
  }
  if (t >= self.nextLineage) {
    let inTop = 0;
    for (const l of top) inTop += l.count;
    const s = [Math.round(t), eco.population - inTop];
    for (let k = 0; k < LINEAGE_TOP; k++) {
      const l = top[k];
      s.push(l ? l.founder : -1, l ? l.count : 0, l ? Math.round(l.hue) : 0);
    }
    stats.lineageSample = s;
    if (pushLineageSample(self.lineage, s)) self.lineageEvery *= 2;
    self.nextLineage = t + self.lineageEvery;
    self.historyJson = null;
  }
  if (!viewed) return;
  stats.lineages = top.map((l): WireLineage => ({ founder: l.founder, hue: Math.round(l.hue), pool: l.pool, count: l.count, ...(l.name ? { name: l.name, ...(l.starter ? { starter: true } : {}) } : {}), ...(l.others.length ? { founders: l.others.sort((a, b) => a - b).slice(0, MAX_GROUP_FOUNDERS) } : {}) }));
  const best = (score: (m: EcoCreature) => number): EcoCreature | null => {
    let w: EcoCreature | null = null;
    for (const m of eco.members) if (!w || score(m) > score(w) || (score(m) === score(w) && m.id < w.id)) w = m;
    return w;
  };
  for (const m of eco.members) for (const b of RECORD_BOARDS) if (boardValue(m, b, eco.config.dt) > 0) { self.offer(eco, m, true); break; }
  const oldest = best((m) => m.ageTicks), parent = best((m) => m.children), killer = best((m) => boardValue(m, "kills"));
  stats.depth = eco.members.reduce((d, m) => Math.max(d, m.depth), 0);
  stats.best = oldest && parent && killer ? { age: oldest.id, children: parent.id, kills: killer.id } : null;
  if (records) {
    stats.records = self.board.snapshot().map((l: any) => ({
      board: l.board as RecordBoard,
      entries: l.entries.map((e: any): WireRecord => ({ id: e.id, hue: Math.round(e.hue), value: Math.round(e.value), from: Math.round(e.from), to: Math.round(e.to), alive: e.alive, plan: e.plan })),
    }));
  }
}

function world(seed: number, plain: boolean): LiveWorld {
  const c = structuredClone(DEFAULT_PREDATOR_CONFIG); // predators and bumps hurt: births, deaths, hunts and bump kills within a few hundred ticks
  c.eco.wasm = false;
  c.eco.collisionDamage = true;
  c.seed = seed;
  const w = new LiveWorld(c, null);
  if (plain) {
    const ch = w.chronicle;
    ch.observe = (eco, stats, records, viewed = true) => plainObserve(ch, eco, stats, records, viewed);
  }
  return w;
}

describe("the stats text", () => {
  for (const seed of [1, 2]) {
    it(`equals the plain pass over a run with births, deaths, records and idle passes, seed ${seed}`, () => {
      const fast = world(seed, false), plain = world(seed, true);
      let compared = 0, recordsSeen = new Set<string>();
      for (let t = 1; t <= 1200; t++) {
        fast.eco.step();
        plain.eco.step();
        if (t === 600) {
          // records far above any living creature, so most passes run below the floors
          for (const w of [fast, plain]) {
            const board = (w.chronicle as any).board;
            const plan = { rayCount: 1, raySpread: 1, rayLength: 1, hiddenLayers: [], memoryShort: 0, memoryLong: 0 };
            for (const b of ["age", "children", "eaten"] as const) for (let k = 0; k < 3; k++) board.offer(b, 0, -1 - k, 1e6 + k, t, false, () => ({ id: -1 - k, species: 0, hue: 1, from: 0, plan }));
          }
        }
        if (t % 20 === 0) {
          const viewers = t % 140 === 0 ? 0 : 1; // an idle pass now and then
          const withRecords = t % 100 === 0;
          const a = JSON.stringify({ ...fast.stats(viewers, withRecords), uptimeS: 0 });
          const b = JSON.stringify({ ...plain.stats(viewers, withRecords), uptimeS: 0 });
          expect(a).toBe(b);
          if (withRecords && viewers) recordsSeen.add(JSON.stringify(JSON.parse(a).records));
          compared++;
        }
      }
      expect(fast.chronicle.history()).toBe(plain.chronicle.history());
      expect(compared).toBe(60);
      expect(recordsSeen.size).toBeGreaterThan(3); // the boards changed: offers ran
      expect(fast.eco.births).toBeGreaterThan(0);
      expect(fast.eco.deaths).toBeGreaterThan(20);
    }, 180_000);
  }
});
