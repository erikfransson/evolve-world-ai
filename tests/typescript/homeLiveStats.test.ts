import { fetchStats, parseStats, statsText, statsUrl } from "../../src/typescript/src/homepage/liveStats.ts";

describe("live stats line", () => {
  it("reads the server's stats address from its WebSocket address", () => {
    expect(statsUrl("wss://example.ts.net")).toBe("https://example.ts.net/stats");
    expect(statsUrl("ws://127.0.0.1:8787/?x=1")).toBe("http://127.0.0.1:8787/stats");
  });

  it("accepts only two whole numbers in range", () => {
    expect(parseStats('{"creatures":2987,"viewers":4}')).toEqual({ creatures: 2987, viewers: 4 });
    for (const bad of ["", "null", "[]", '"x"', '{"creatures":1.5,"viewers":1}', '{"creatures":-1,"viewers":1}', '{"creatures":1e9,"viewers":1}', '{"creatures":"5","viewers":1}', '{"creatures":5}', `{"creatures":1,"viewers":1,"pad":"${"x".repeat(600)}"}`]) {
      expect(parseStats(bad), bad.slice(0, 40)).toBeNull();
    }
    expect(statsText({ creatures: 2987, viewers: 4 })).toBe("2,987 creatures alive · 4 watching");
    expect(statsText({ creatures: 0, viewers: 1 })).toBe("No creatures right now, add the first one · 1 watching");
    expect(statsText({ creatures: 1, viewers: 0 })).toBe("1 creature alive");
  });

  it("reads at most a few hundred bytes of the answer, however much the server sends", async () => {
    try {
      let pulled = 0;
      const endless = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(100).fill(32)); } });
      vi.stubGlobal("fetch", async () => new Response(endless, { status: 200 }));
      expect(await fetchStats("http://x/stats")).toBeNull();
      expect(pulled).toBeLessThan(10);
      vi.stubGlobal("fetch", async () => new Response('{"creatures":5,"viewers":2}', { status: 200 }));
      expect(await fetchStats("http://x/stats")).toEqual({ creatures: 5, viewers: 2 });
      vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
      expect(await fetchStats("http://x/stats")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
