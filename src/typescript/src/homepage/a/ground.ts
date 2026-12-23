import { GROUND_FILES } from "../../live/mapFiles.ts";
import preview from "../../live/maps/clock-ground-preview.webp";
import { context2d, makeCanvas } from "../../ui/canvas.ts";

// The Live map's ground picture, with more contrast and colour than on the Live page. The tone curve below maps the brightness of each pixel.
type Picture = OffscreenCanvas | HTMLCanvasElement;

const CURVE = { from: [0, 0.12, 0.2, 0.45, 0.7, 1], light: [0, 0.09, 0.185, 0.53, 0.8, 1], colour: [1, 1.05, 1.15, 1.35, 1.3, 1] } as const;
const STRIP = 1 << 19; // pixels changed at once, so a big picture does not hold up the page

function table(from: readonly number[], to: readonly number[]): Float32Array {
  const out = new Float32Array(256);
  let k = 0;
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    while (k < from.length - 2 && x > from[k + 1]!) k++;
    out[i] = to[k]! + ((to[k + 1]! - to[k]!) * (x - from[k]!)) / (from[k + 1]! - from[k]!);
  }
  return out;
}

// Applies the curve in place: a new brightness, and the distance from grey scaled.
export function tone(px: Uint8ClampedArray): void {
  const light = table(CURVE.from, CURVE.light);
  const colour = table(CURVE.from, CURVE.colour);
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i]!;
    const g = px[i + 1]!;
    const b = px[i + 2]!;
    const y = (r * 77 + g * 151 + b * 28) >> 8;
    const l = light[y]! * 255;
    const c = colour[y]!;
    px[i] = l + (r - y) * c;
    px[i + 1] = l + (g - y) * c;
    px[i + 2] = l + (b - y) * c;
  }
}

const pause = (): Promise<void> => new Promise((ok) => setTimeout(ok));

async function paint(img: HTMLImageElement): Promise<Picture | null> {
  const { naturalWidth: w, naturalHeight: h } = img;
  const canvas = makeCanvas(w, h);
  const ctx = context2d(canvas);
  if (!canvas || !ctx || !w) return null;
  ctx.drawImage(img, 0, 0);
  const rows = Math.ceil(STRIP / w);
  for (let y = 0; y < h; y += rows) {
    const part = ctx.getImageData(0, y, w, Math.min(rows, h - y));
    tone(part.data);
    ctx.putImageData(part, 0, y);
    if (y + rows < h) await pause();
  }
  return canvas;
}

async function load(src: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

// Loads the picture, first a tiny one that is part of the script. changed runs whenever a better one is painted.
export class Ground {
  private picture: Picture | null = null;
  private level = -1; // 0 the tiny one, 1 the full size
  private stopped = false;

  constructor(large: boolean, changed: () => void) {
    const { images } = GROUND_FILES.clock!;
    const show = async (level: number, src: string): Promise<void> => {
      const picture = await paint(await load(src));
      if (this.stopped || level < this.level) return;
      this.level = level;
      this.picture = picture;
      changed();
    };
    show(0, preview).catch(() => {}); // without a picture the page shows its plain ground
    show(1, images[large ? "0.05" : "0.025"]!).catch(() => {});
  }

  get(): Picture | null {
    return this.picture;
  }

  stop(): void {
    this.stopped = true;
    this.picture = null;
  }
}
