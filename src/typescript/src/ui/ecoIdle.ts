import { itemCounts } from "../sim/config.ts";
import { startRng } from "../sim/ecoConfig.ts";
import type { EcoConfig } from "../sim/ecoConfig.ts";
import { HIT_FOOD, HIT_POISON } from "../sim/types.ts";
import { World } from "../sim/world.ts";
import { readyTerrainOf } from "../sim/terrain.ts";
import { BACKGROUND, FLOOR, FOOD, POISON, WALL, fillItemDiscs } from "./scene.ts";
import { drawTerrain } from "./terrainScene.ts";

const MARGIN = 12; // CSS px around the world
const TERRAIN_KEYS = ["stoneDensity", "ridgeDensity", "slowDensity", "fastDensity", "slowSize", "fastSize"] as const; // what terrainOf reads
const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';

// The starting items as the run will scatter them (same seed and stream), rebuilt only when the settings that shape them change.
let cached: { key: string; world: World | null } = { key: "", world: null };
export function startItems(config: EcoConfig): World | null {
  const { food, poison } = itemCounts(config);
  const key = [config.seed, config.world.map, config.world.width, config.world.height, config.world.itemRadius, config.creature.rayLength, food, poison, ...TERRAIN_KEYS.map((k) => config.world[k])].join();
  if (cached.key === key) return cached.world;
  let world: World | null = null;
  try {
    world = new World(config, food + poison);
    world.scatter(food, poison, startRng(config));
  } catch (error) {
    console.warn("No preview for these settings:", error);
  }
  cached = { key, world };
  return world;
}

function drawItems(ctx: CanvasRenderingContext2D, world: World, config: EcoConfig, x: number, y: number, scale: number, dpr: number): void {
  const r = Math.max(config.world.itemRadius * scale, 0.9 * dpr);
  for (const [kind, color] of [[HIT_FOOD, FOOD], [HIT_POISON, POISON]] as const) {
    ctx.globalAlpha = 0.85;
    fillItemDiscs(ctx, world, kind, color, r, x, y, scale);
  }
  ctx.globalAlpha = 1;
}

// The world with its starting food and poison fitted into the canvas, drawn before a run starts. w and h are canvas pixels.
export function drawIdleWorld(ctx: CanvasRenderingContext2D, config: EcoConfig, w: number, h: number, dpr: number): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = BACKGROUND;
  ctx.fillRect(0, 0, w, h);
  const scale = Math.min((w - 2 * MARGIN * dpr) / config.world.width, (h - 2 * MARGIN * dpr) / config.world.height);
  if (!(scale > 0)) return;
  const ww = config.world.width * scale;
  const wh = config.world.height * scale;
  const x = (w - ww) / 2;
  const y = (h - wh) / 2;
  ctx.fillStyle = FLOOR;
  ctx.fillRect(x, y, ww, wh);
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  const terrain = readyTerrainOf(config); // none while a named map is on its way from the page's map worker
  if (terrain) drawTerrain(ctx, terrain, scale, undefined, true);
  ctx.restore();
  const items = terrain ? startItems(config) : null;
  if (items) drawItems(ctx, items, config, x, y, scale, dpr);
  ctx.strokeStyle = WALL;
  ctx.lineWidth = 2 * dpr;
  ctx.strokeRect(x, y, ww, wh);
  if (terrain) return;
  ctx.fillStyle = "rgba(8, 21, 16, 0.86)"; // plate so the words stay readable
  ctx.beginPath();
  ctx.roundRect(w / 2 - 80 * dpr, h / 2 - 18 * dpr, 160 * dpr, 36 * dpr, 10 * dpr);
  ctx.fill();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#d6e4dc";
  ctx.font = `500 ${14 * dpr}px ${FONT}`;
  ctx.fillText("Building the map", w / 2, h / 2);
}
