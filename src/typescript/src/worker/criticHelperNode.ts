// Node entry of the critic's worker (worker_threads).
import { parentPort } from "node:worker_threads";
import { criticHelper } from "./criticRunner.ts";
import type { CriticJob } from "../sim/rl/criticTrain.ts";

parentPort!.on("message", (job: CriticJob) => parentPort!.postMessage(criticHelper(job)));
