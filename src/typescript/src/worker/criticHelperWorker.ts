// Browser entry of the critic's worker, spawned by the Arena's workers.
import { criticHelper } from "./criticRunner.ts";
import type { CriticJob } from "../sim/rl/criticTrain.ts";

self.onmessage = (e: MessageEvent<CriticJob>) => self.postMessage(criticHelper(e.data));
