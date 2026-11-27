// Node entry of the critic helper (worker_threads), see sim/rl/criticOffload.ts.
import { parentPort, workerData } from "node:worker_threads";
import { FLAG_READY, criticHelperRun } from "../sim/rl/criticOffload.ts";
import type { CriticBegin } from "../sim/rl/criticOffload.ts";

parentPort!.on("message", (msg: CriticBegin) => criticHelperRun(msg));
Atomics.store(new Int32Array((workerData as { flags: SharedArrayBuffer }).flags), FLAG_READY, 1);
Atomics.notify(new Int32Array((workerData as { flags: SharedArrayBuffer }).flags), FLAG_READY);
