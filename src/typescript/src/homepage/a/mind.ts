import { HIT_CREATURE, HIT_FOOD, HIT_NONE, HIT_POISON, HIT_WALL } from "../../sim/types.ts";
import type { EcoCreature } from "../../sim/ecosystem.ts";
import { OUTPUT_SIZE, inputLayout } from "../../sim/sensors.ts";
import { themeColors } from "../../ui/themeColors.ts";
import type { Life } from "./life.ts";
import type { Layer } from "./loop.ts";

// The brain of the followed creature, drawn inside its body: heading up, the rays come in from outside, what they report sits just inside the skin,
// every hidden layer is a ring further in, and turn and thrust are in the middle. Real weights and the activations of the last tick, eased a little.
// Radii are shares of the body's. The targets of the memory units, also outputs, are left out.
const SKIN = 0.76; // the body's share of the picture, the rest is for the rays
const FEATURE_FROM = 0.95; // the outermost ray feature
const FEATURE_STEP = 0.042;
const OWN_RING = 0.655; // energy, speed and memory
const HIDDEN_FROM = 0.575;
const HIDDEN_TO = 0.26;
const OUT_X = 0.115;
const BUCKETS = 5; // line strengths per sign
const WEAK = 0.17; // connections below this share of the strongest one are left out
const EASE = 9; // per second

interface Node {
  x: number;
  y: number;
  r: number;
}
interface Plan {
  id: number;
  layers: Node[][]; // inputs, hidden layers, turn and thrust
  shown: Float32Array[]; // eased activations
}

const polar = (a: number, d: number, r: number): Node => ({ x: Math.sin(a) * d, y: -Math.cos(a) * d, r });

function planOf(m: EcoCreature, life: Life): Plan {
  const { brain, plan, rayOffsets } = m.creature;
  const io = inputLayout(life.eco.config, plan);
  const layers: Node[][] = [[]];
  for (let k = 0; k < io.rays; k++) for (let f = 0; f < io.rayFeatures; f++) layers[0]!.push(polar(rayOffsets[k]!, FEATURE_FROM - f * FEATURE_STEP, 0.0125));
  const own = io.size - io.rays * io.rayFeatures;
  for (let k = 0; k < own; k++) layers[0]!.push(polar((2 * Math.PI * (k + 0.5)) / own, OWN_RING, 0.0125));

  const hidden = brain.sizes.length - 2;
  for (let l = 1; l <= hidden; l++) {
    const n = brain.sizes[l]!;
    const from = layers[l - 1]!;
    const w = brain.weights[l - 1]!;
    // Each neuron wants to sit on the side its strongest connections come from; the places on the ring are given out in that order.
    const wish = Array.from({ length: n }, (_, j) => {
      let x = 0;
      let y = 0;
      from.forEach((p, i) => {
        const s = w[j * from.length + i]! ** 2 / Math.max(0.05, Math.hypot(p.x, p.y));
        x += p.x * s;
        y += p.y * s;
      });
      return { j, a: Math.atan2(x, -y) };
    }).sort((a, b) => a.a - b.a);
    const at = hidden > 1 ? HIDDEN_FROM + ((HIDDEN_TO - HIDDEN_FROM) * (l - 1)) / (hidden - 1) : (HIDDEN_FROM + HIDDEN_TO) / 2;
    const ring = new Array<Node>(n);
    wish.forEach(({ j }, place) => (ring[j] = polar(wish[0]!.a + (2 * Math.PI * place) / n, at, Math.min(0.019, (2.2 * at) / n))));
    layers.push(ring);
  }
  layers.push([{ x: -OUT_X, y: 0, r: 0.042 }, { x: OUT_X, y: 0, r: 0.042 }]);
  return { id: m.id, layers, shown: brain.sizes.map((n) => new Float32Array(n)) };
}

// Where the curve between two neurons bends: round the middle, on the shorter side, so the connections circle it instead of crossing it.
function bend(a: Node, b: Node): [number, number] {
  const ra = Math.hypot(a.x, a.y);
  const rb = Math.hypot(b.x, b.y);
  const x = a.x / ra + b.x / rb;
  const y = a.y / ra + b.y / rb;
  const n = Math.hypot(x, y);
  if (n < 0.05) return [(a.x + b.x) / 2, (a.y + b.y) / 2]; // opposite sides
  const r = ((ra + rb) / 2) * Math.min(1.35, 2 / n);
  return [(x / n) * r, (y / n) * r];
}

const hex = (c: string, a: number): string => c + Math.round(255 * a).toString(16).padStart(2, "0");

export function mindLayer(canvas: HTMLCanvasElement, life: () => Life | null): Layer {
  let plan: Plan | null = null;
  let peak = 0; // the strongest connection
  const lines: number[][] = Array.from({ length: 2 * BUCKETS }, () => []);
  return {
    canvas,
    maxDpr: 2,
    draw(ctx, w, h, dt) {
      const l = life();
      l?.advance(dt);
      ctx.clearRect(0, 0, w, h);
      const m = l?.followed;
      if (!l || !m) { // still loading: the empty body
        ctx.beginPath();
        ctx.arc(w / 2, h / 2, (Math.min(w, h) / 2) * SKIN, 0, 2 * Math.PI);
        ctx.strokeStyle = themeColors().label;
        ctx.lineWidth = 3;
        ctx.stroke();
        return;
      }
      const fresh = plan?.id !== m.id;
      if (!plan || fresh) plan = planOf(m, l);
      const c = themeColors();
      const { brain, rays, rayOffsets } = m.creature;
      const acts = brain.layerActivations();
      const f = fresh || dt === 0 ? 1 : 1 - Math.exp(-dt * EASE);
      plan.shown.forEach((s, i) => {
        const a = acts[i];
        if (a) for (let k = 0; k < s.length; k++) s[k]! += (a[k]! - s[k]!) * f;
      });

      const S = Math.min(w, h) / 2;
      const R = S * SKIN;
      ctx.translate(w / 2, h / 2);

      // The rays, as long as what they found is far.
      ctx.lineCap = "round";
      rays.forEach((ray, k) => {
        const a = rayOffsets[k]!;
        const far = ray.kind === HIT_NONE ? 1 : 1 - ray.closeness;
        const end = polar(a, R + 5 + (S - R - 12) * far, 0);
        const start = polar(a, R + 5, 0);
        ctx.strokeStyle = ctx.fillStyle = ray.kind === HIT_FOOD ? c.food : ray.kind === HIT_POISON ? c.poison : ray.kind === HIT_WALL ? c.gold : ray.kind === HIT_CREATURE ? c.train : c.label;
        ctx.globalAlpha = ray.kind === HIT_NONE ? 0.45 : 1;
        ctx.lineWidth = ray.kind === HIT_NONE ? 1.2 : 2.6;
        ctx.beginPath();
        ctx.moveTo(start.x, start.y);
        ctx.lineTo(end.x, end.y);
        ctx.stroke();
        if (ray.kind !== HIT_NONE) {
          ctx.beginPath();
          ctx.arc(end.x, end.y, 5, 0, 2 * Math.PI);
          ctx.fill();
        }
      });
      ctx.globalAlpha = 1;

      // The body.
      ctx.beginPath();
      ctx.arc(0, 0, R, 0, 2 * Math.PI);
      ctx.fillStyle = `hsl(${m.hue}, 38%, 7%)`;
      ctx.fill();
      ctx.strokeStyle = `hsl(${m.hue}, 75%, 62%)`;
      ctx.lineWidth = Math.max(3, R * 0.012);
      ctx.stroke();
      ctx.beginPath(); // the nose: it swims this way
      ctx.moveTo(0, -R * 1.085);
      ctx.lineTo(-R * 0.045, -R * 1.02);
      ctx.lineTo(R * 0.045, -R * 1.02);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fill();

      // The connections that matter now: weight times the signal through it, the strongest last.
      let top = 0.05;
      for (let layer = 0; layer + 1 < plan.layers.length; layer++) {
        const signal = plan.shown[layer]!;
        const weights = brain.weights[layer]!;
        const n = signal.length;
        for (let k = plan.layers[layer + 1]!.length * n - 1; k >= 0; k--) top = Math.max(top, Math.abs(weights[k]! * signal[k % n]!));
      }
      peak = fresh ? top : Math.max(top, peak * 0.985); // falls slowly, so the lines do not flicker
      for (const b of lines) b.length = 0;
      for (let layer = 0; layer + 1 < plan.layers.length; layer++) {
        const from = plan.layers[layer]!;
        const to = plan.layers[layer + 1]!;
        const signal = plan.shown[layer]!;
        const weights = brain.weights[layer]!;
        const n = signal.length;
        for (let j = 0; j < to.length; j++) {
          for (let i = 0; i < n; i++) {
            const v = weights[j * n + i]! * signal[i]!;
            const rel = Math.abs(v) / peak;
            if (rel < WEAK) continue;
            const b = Math.min(BUCKETS - 1, Math.floor(((rel - WEAK) / (1 - WEAK)) * BUCKETS));
            const p = from[i]!;
            const q = to[j]!;
            const [x, y] = bend(p, q);
            lines[(v > 0 ? BUCKETS : 0) + b]!.push(p.x * R, p.y * R, x * R, y * R, q.x * R, q.y * R);
          }
        }
      }
      ctx.globalCompositeOperation = "lighter";
      for (let b = 0; b < BUCKETS; b++) {
        for (let sign = 0; sign < 2; sign++) {
          const list = lines[sign * BUCKETS + b]!;
          if (list.length === 0) continue;
          ctx.strokeStyle = hex(sign ? c.positive : c.negative, 0.15 + 0.62 * (b / (BUCKETS - 1)) ** 1.2);
          ctx.lineWidth = (R / 340) * (0.8 + 0.5 * b);
          ctx.beginPath();
          for (let i = 0; i < list.length; i += 6) {
            ctx.moveTo(list[i]!, list[i + 1]!);
            ctx.quadraticCurveTo(list[i + 2]!, list[i + 3]!, list[i + 4]!, list[i + 5]!);
          }
          ctx.stroke();
        }
      }
      ctx.globalCompositeOperation = "source-over";

      // The neurons, filled by how strongly they fire.
      plan.layers.forEach((nodes, layer) => {
        const last = layer === plan!.layers.length - 1;
        nodes.forEach((p, i) => {
          const v = Math.min(1, Math.max(-1, plan!.shown[layer]![i]!));
          const r = Math.max(last ? 5 : 1.6, p.r * R);
          ctx.beginPath();
          ctx.arc(p.x * R, p.y * R, r, 0, 2 * Math.PI);
          ctx.fillStyle = c.node;
          ctx.fill();
          if (Math.abs(v) > 0.03) {
            ctx.fillStyle = hex(v > 0 ? c.positive : c.negative, Math.abs(v) ** 0.7);
            ctx.fill();
          }
          ctx.strokeStyle = c.ring;
          ctx.lineWidth = last ? 1.6 : 0.8;
          ctx.stroke();
        });
      });

      // Turn and thrust, by name.
      ctx.font = `600 ${Math.max(10.5, R * 0.04)}px Inter, system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.lineWidth = 4;
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#0a1411";
      ctx.fillStyle = c.text;
      ["turn", "thrust"].slice(0, OUTPUT_SIZE).forEach((name, i) => {
        const p = plan!.layers.at(-1)![i]!;
        ctx.strokeText(name, p.x * R, (p.y + p.r) * R + 5);
        ctx.fillText(name, p.x * R, (p.y + p.r) * R + 5);
      });
    },
  };
}
