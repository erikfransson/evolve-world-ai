// Browser entry of an RL helper, spawned by the Arena worker's pool.
import { rlHelper, rlTransferList } from "./rlPool.ts";
import type { RlJob } from "./rlPool.ts";

const help = rlHelper();
self.onmessage = (e: MessageEvent<RlJob>) => {
  for (const done of help(e.data)) self.postMessage(done, { transfer: rlTransferList(done) });
};
