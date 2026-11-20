// Browser entry of a league helper, spawned by the Self-play worker's pool.
import { leagueHelper, leagueTransferList } from "./leaguePoolCore.ts";
import type { LeagueIn } from "./leaguePoolCore.ts";

const help = leagueHelper();
self.onmessage = (e: MessageEvent<LeagueIn>) => {
  const out = help(e.data);
  if (out) self.postMessage(out, { transfer: leagueTransferList(out) });
};
