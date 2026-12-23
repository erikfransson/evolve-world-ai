// Node entry of an RL helper (worker_threads).
import { parentPort } from "node:worker_threads";
import { rlHelper, rlTransferList } from "./rlPool.ts";
import type { RlJob } from "./rlPool.ts";
import "../sim/rl/procEnv.ts"; // registers self-play episodes in this thread

const help = rlHelper();
parentPort!.on("message", (job: RlJob) => {
  for (const done of help(job)) parentPort!.postMessage(done, rlTransferList(done));
});
