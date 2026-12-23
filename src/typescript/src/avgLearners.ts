// Weight mean of learner files that share one body plan (checkpoints of one run), written as a learner file.
// Usage: node src/avgLearners.ts FILE... --out OUT
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fail, prepareOut, strictArgs } from "./cliArgs.ts";
import { averageLearners } from "./sim/rl/average.ts";
import { serialiseLearner } from "./sim/rl/library.ts";
import { loadLearners } from "./learnerSpec.ts";

function main(): void {
  const { values, positionals } = strictArgs({ args: process.argv.slice(2), allowPositionals: true, options: { out: { type: "string" } } });
  if (positionals.length === 0 || !values.out) fail("usage: avgLearners.ts FILE... --out OUT");
  prepareOut(values.out);
  const avg = averageLearners(positionals.map((f) => loadLearners(f, "")[0]!.learner));
  if (typeof avg === "string") fail(avg);
  else {
    writeFileSync(resolve(values.out!), JSON.stringify(serialiseLearner(avg)) + "\n");
    console.log(`averaged ${positionals.length} learners into ${values.out}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
