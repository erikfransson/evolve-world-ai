import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
import { versionFileText } from "./src/live/freshness.ts";
import { fillParts } from "./src/ui/pageParts.ts";

// live/version.json in the build, from version.ts: an open Live tab asks it to learn that a newer page is deployed (src/live/freshness.ts).
export const liveVersionFile: Plugin = {
  name: "live-version-file",
  apply: "build",
  generateBundle() {
    this.emitFile({ type: "asset", fileName: "live/version.json", source: versionFileText() });
  },
};

// The markup the world pages share, written into their html (src/ui/pageParts.ts).
const pageParts: Plugin = { name: "page-parts", transformIndexHtml: fillParts };

// One HTML entry per page: the landing page plus a folder per mode.
const pages = ["index.html", "trials/index.html", "ecosystem/index.html", "live/index.html", "arena/index.html", "predators/index.html"]; // predators/ is only a redirect to the landing page for old links

// Relative base works on any host path (e.g. GitHub Pages project sites).
export default defineConfig({
  base: "./",
  plugins: [liveVersionFile, pageParts],
  build: {
    rollupOptions: {
      input: pages.map((p) => resolve(import.meta.dirname, p)),
    },
  },
  // Tests live outside this folder; the DOM test environment fetches them through the dev server.
  server: { fs: { allow: [".", "../../tests"] } },
  test: {
    dir: "../../tests/typescript",
    globals: true,
    testTimeout: 20_000, // the simulation tests slow down a lot under coverage or a busy machine
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // CLI scripts and worker entry stubs run as their own processes, so tests cover them by spawning (cli.test.ts), which v8 cannot see.
      exclude: ["src/headless.ts", "src/bench.ts", "src/buildPool.ts", "src/ecoBench.ts", "src/wasmBench.ts", "src/rlTrain.ts", "src/rlBench.ts", "src/worker/evalWorker.ts", "src/worker/evalWorkerNode.ts", "src/worker/rlHelperNode.ts", "src/worker/rlHelperWorker.ts", "src/worker/ecoHelperNode.ts", "src/worker/ecoHelperWorker.ts"],
      reporter: ["text-summary", "html", "json-summary"],
    },
  },
});
