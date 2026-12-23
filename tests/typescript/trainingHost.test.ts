import { hostTraining } from "../../src/typescript/src/worker/trainingHost.ts";
import type { TrainingAssets } from "../../src/typescript/src/worker/trainingHost.ts";
import { TrainingRun } from "../../src/typescript/src/worker/trainingRun.ts";

// The worker body of a training run, with a stand-in worker scope and a run that writes down what reaches it.

const start = { type: "start" as const, poolUrl: "pool", libraryUrl: "library", foundersUrl: "founders" };
type Start = typeof start & { name?: string };

let log: string[];
let scope: { onmessage: (e: { data: { type: string } }) => void; addEventListener: (type: string, fn: (e: object) => void) => void; postMessage: (m: object) => void };
let posted: object[];
let handlers: Map<string, (e: object) => void>;
let answer: () => void; // lets the downloads finish, all of them missing
let finish: { ok: () => void; fail: (e: unknown) => void };
let assets: TrainingAssets;

class Run extends TrainingRun {
  run(): Promise<void> {
    log.push("run");
    return new Promise((ok, fail) => (finish = { ok, fail }));
  }
  override stop(): void {
    super.stop();
    log.push("stop");
  }
}
const host = (make = (s: Start, a: TrainingAssets): Run => {
  log.push(`make ${s.name ?? ""}`.trim());
  assets = a;
  return new Run();
}): void => hostTraining<Start, { type: string }, Run>(make, (_, msg) => void log.push(msg.type));
const send = (data: { type: string; name?: string }): void => scope.onmessage({ data });
const settle = (): Promise<void> => new Promise((done) => setTimeout(done));

beforeEach(() => {
  log = [];
  posted = [];
  handlers = new Map();
  scope = { onmessage: () => {}, addEventListener: (type, fn) => void handlers.set(type, fn), postMessage: (m) => void posted.push(m) };
  const loaded = new Promise<void>((done) => (answer = done));
  vi.stubGlobal("self", scope);
  vi.stubGlobal("fetch", () => loaded.then(() => ({ ok: false })));
});
afterEach(() => vi.unstubAllGlobals());

describe("the body of a training worker", () => {
  it("keeps messages that come while the files load, in order, and starts without the files", async () => {
    host();
    send(start);
    send({ type: "pause" });
    send({ type: "gentle" });
    await settle();
    expect(log).toEqual([]);
    answer();
    await settle();
    expect(log).toEqual(["make", "pause", "gentle", "run"]);
    expect([assets.pool, assets.founders]).toEqual([null, []]);
    send({ type: "resume" });
    expect(log.at(-1)).toBe("resume");
    finish.ok();
    await settle();
    expect(posted).toEqual([]);
  });

  it("ignores a second start, also while the first still loads", async () => {
    host();
    send({ ...start, name: "first" });
    send({ ...start, name: "second" });
    answer();
    await settle();
    send({ ...start, name: "third" });
    await settle();
    expect(log).toEqual(["make first", "run"]);
  });

  it("reports a run that fails and stops it, and a run that cannot be made", async () => {
    answer();
    host();
    send(start);
    await settle();
    finish.fail(new Error("helper gone"));
    await settle();
    expect(log).toEqual(["make", "run", "stop"]);
    expect(posted).toEqual([{ type: "error", message: "helper gone" }]);

    host(() => { throw new Error("choose at least one environment"); });
    send(start);
    await settle();
    expect(posted.at(-1)).toEqual({ type: "error", message: "choose at least one environment" });
  });

  it("reports what escapes the run, once, by its message", () => {
    host();
    const preventDefault = vi.fn();
    handlers.get("error")!({ preventDefault, error: new Error("out of memory"), message: "Uncaught Error" });
    handlers.get("error")!({ preventDefault, message: "script failed" }); // some errors come without the object
    handlers.get("unhandledrejection")!({ preventDefault, reason: "lost" });
    expect(posted).toEqual(["out of memory", "script failed", "lost"].map((message) => ({ type: "error", message })));
    expect(preventDefault).toHaveBeenCalledTimes(3);
  });
});
