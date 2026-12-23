// Browser entry of a league helper, spawned by the Self-play worker's pool.
import { leagueHelper, leagueTransferList } from "./leaguePool.ts";
import type { LeagueIn } from "./leaguePool.ts";

const help = leagueHelper();
self.onmessage = (e: MessageEvent<LeagueIn>) => {
  for (const out of help(e.data)) self.postMessage(out, { transfer: leagueTransferList(out) });
};
