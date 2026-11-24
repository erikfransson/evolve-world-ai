// Node entry of the critic helper (worker_threads), see sim/rl/criticOffload.ts.
import { parentPort } from "node:worker_threads";
import { criticHelperRun } from "../sim/rl/criticOffload.ts";
import type { CriticBegin } from "../sim/rl/criticOffload.ts";

parentPort!.on("message", (msg: CriticBegin) => criticHelperRun(msg));
