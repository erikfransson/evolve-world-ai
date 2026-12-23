import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { COLOR_TOKENS } from "../../src/typescript/src/ui/themeColors.ts";

const SRC = resolve(process.cwd(), "src");
const base = readFileSync(resolve(SRC, "base.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function block(start: string): Map<string, string> {
  const from = base.indexOf(start);
  if (from < 0) throw new Error(`no ${start} in base.css`);
  return new Map([...base.slice(from, base.indexOf("}", from)).matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}
const tokens = block(":root {");

type Rgba = [number, number, number, number];
function parse(css: string): Rgba {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(css)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)).concat(1) as Rgba;
  }
  const n = /^rgba\(([^)]+)\)$/.exec(css)?.[1]?.split(",").map(Number);
  if (n?.length !== 4) throw new Error(`not a plain colour: ${css}`);
  return n as Rgba;
}
const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3])).concat(1) as Rgba;
const luminance = (c: Rgba): number => {
  const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
function contrast(text: string, ground: string): number {
  const g = parse(ground);
  const [a, b] = [luminance(over(parse(text), g)), luminance(g)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const TEXT = ["--text", "--text-soft", "--muted", "--accent", "--danger", "--warn", "--live-text", "--c-green", "--c-sky", "--c-gold", "--c-red", "--c-violet", "--c-food", "--c-poison", "--c-prey", "--baseline", "--brain-short-text", "--brain-long-text"];

describe("the colour tokens", () => {
  it("text colours reach WCAG AA on every surface", () => {
    const low: string[] = [];
    for (const t of TEXT) for (const s of ["--bg", "--card", "--card-hi"]) {
      if (t === "--c-poison" && s === "--card-hi") continue; // the world's poison colour, never written on a hovered row
      const c = contrast(tokens.get(t)!, tokens.get(s)!);
      if (c < 4.5) low.push(`${t} on ${s}: ${c.toFixed(2)}`);
    }
    for (const [t, s] of [["--on-accent", "--accent"], ["--on-accent", "--accent-hover"], ["--on-fill", "--danger-fill"]] as const) {
      const c = contrast(tokens.get(t)!, tokens.get(s)!);
      if (c < 4.5) low.push(`${t} on ${s}: ${c.toFixed(2)}`);
    }
    expect(low).toEqual([]);
  });

  it("the browser bar has the page's background on every page", () => {
    for (const page of ["", "live/", "ecosystem/", "trials/", "arena/"]) {
      const html = readFileSync(resolve(SRC, "..", page, "index.html"), "utf8");
      expect(/name="theme-color" content="([^"]+)"/.exec(html)?.[1], page).toBe(tokens.get("--bg"));
    }
  });
  it("canvas code gets plain colours", () => {
    for (const [token] of Object.values(COLOR_TOKENS)) expect(() => parse(tokens.get(token)!), token).not.toThrow();
  });
});

it("the stand-in colours of themeColors.ts are the tokens", () => {
  for (const [token, value] of Object.values(COLOR_TOKENS)) expect(tokens.get(token), token).toBe(value);
});

it("every token a stylesheet uses exists", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".css"));
  const css = files.map((f) => readFileSync(resolve(SRC, f), "utf8")).join("\n");
  const code = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(resolve(SRC, f), "utf8")).join("\n"); // some are set by scripts
  const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!));
  const missing = [...new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]!))].filter((t) => !defined.has(t) && !code.includes(t));
  expect(missing).toEqual([]);
});
