// Node entry of a league helper (worker_threads).
import { parentPort } from "node:worker_threads";
import { leagueHelper, leagueTransferList } from "./leaguePool.ts";
import type { LeagueIn } from "./leaguePool.ts";

const help = leagueHelper();
parentPort!.on("message", (msg: LeagueIn) => {
  const out = help(msg);
  if (out) parentPort!.postMessage(out, leagueTransferList(out));
});
