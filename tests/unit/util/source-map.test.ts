import { SourceMapGenerator } from "source-map";
import { describe, expect, it, vi } from "vitest";

import { createSourceMapCache, resolveFrames, type RawFrame } from "../../../src/util/source-map.js";

// A synthetic minified bundle's source map. Generated `chunk.js` is a single
// long line (line 1) with mappings to two original sources:
//   col 14  → src/components/AgreementCard.tsx:47:8 (function "AgreementCard")
//   col 200 → src/pages/Agreements.tsx:320:14 (function "Agreements")
function buildSyntheticSourceMap(): string {
  const gen = new SourceMapGenerator({ file: "chunk-ABC.js" });
  gen.addMapping({
    generated: { line: 1, column: 14 },
    original: { line: 47, column: 8 },
    source: "src/components/AgreementCard.tsx",
    name: "AgreementCard",
  });
  gen.addMapping({
    generated: { line: 1, column: 200 },
    original: { line: 320, column: 14 },
    source: "src/pages/Agreements.tsx",
    name: "Agreements",
  });
  return gen.toString();
}

function makeFetcher(routes: Record<string, { status: number; body?: string }>): typeof fetch {
  return (async (url: string) => {
    const route = routes[url];
    if (route === undefined) return new Response("", { status: 404 });
    return new Response(route.body ?? "", { status: route.status });
  }) as unknown as typeof fetch;
}

describe("source-map cache", () => {
  it("resolves frames against a served .map (real-world incident shape)", async () => {
    const mapBody = buildSyntheticSourceMap();
    const fetcher = makeFetcher({
      "https://app.example.com/assets/chunk-ABC.js.map": { status: 200, body: mapBody },
    });
    const cache = createSourceMapCache({ fetcher });
    const frames: RawFrame[] = [
      { file: "https://app.example.com/assets/chunk-ABC.js", line: 1, column: 200, function: "b" },
      { file: "https://app.example.com/assets/chunk-ABC.js", line: 1, column: 14, function: "a" },
    ];
    const resolved = await resolveFrames(frames, 40, cache);
    expect(resolved).toHaveLength(2);
    expect(resolved[0]).toMatchObject({
      file: "src/pages/Agreements.tsx",
      line: 320,
      source_mapped: true,
    });
    expect(resolved[1]).toMatchObject({
      file: "src/components/AgreementCard.tsx",
      line: 47,
      source_mapped: true,
    });
    await cache.destroy();
  });

  it("keeps raw frame and stamps source_mapped: false on 404 .map", async () => {
    const fetcher = makeFetcher({}); // every URL 404s
    const failureLog: Array<{ scriptUrl: string; reason: string }> = [];
    const cache = createSourceMapCache({
      fetcher,
      onResolveFailure: (scriptUrl, reason) => failureLog.push({ scriptUrl, reason }),
    });
    const frames: RawFrame[] = [
      { file: "https://x.test/no-map.js", line: 1, column: 50, function: "f" },
    ];
    const resolved = await resolveFrames(frames, 40, cache);
    expect(resolved).toEqual([
      { file: "https://x.test/no-map.js", line: 1, column: 50, function: "f", source_mapped: false },
    ]);
    expect(failureLog).toEqual([{ scriptUrl: "https://x.test/no-map.js", reason: "http_404" }]);
    await cache.destroy();
  });

  it("keeps raw frame on invalid JSON .map", async () => {
    const fetcher = makeFetcher({
      "https://x.test/bad.js.map": { status: 200, body: "not-json{" },
    });
    const cache = createSourceMapCache({ fetcher });
    const frames: RawFrame[] = [{ file: "https://x.test/bad.js", line: 1, column: 0 }];
    const resolved = await resolveFrames(frames, 40, cache);
    expect(resolved[0]?.source_mapped).toBe(false);
    await cache.destroy();
  });

  it("caches a single fetch across repeated frame resolutions", async () => {
    const mapBody = buildSyntheticSourceMap();
    const fetchSpy = vi.fn(makeFetcher({
      "https://app.example.com/assets/chunk-ABC.js.map": { status: 200, body: mapBody },
    }));
    const cache = createSourceMapCache({ fetcher: fetchSpy as unknown as typeof fetch });
    const frames: RawFrame[] = Array.from({ length: 10 }, () => ({
      file: "https://app.example.com/assets/chunk-ABC.js",
      line: 1,
      column: 14,
    }));
    await resolveFrames(frames, 40, cache);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await cache.destroy();
  });

  it("caches failures so we don't retry every frame", async () => {
    const fetchSpy = vi.fn(makeFetcher({}));
    const cache = createSourceMapCache({ fetcher: fetchSpy as unknown as typeof fetch });
    const frames: RawFrame[] = Array.from({ length: 5 }, () => ({
      file: "https://x.test/no-map.js",
      line: 1,
      column: 0,
    }));
    await resolveFrames(frames, 40, cache);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await cache.destroy();
  });

  it("evicts oldest entry when maxEntries is exceeded", async () => {
    const fetchSpy = vi.fn((() => {
      // every request returns a tiny valid map
      return Promise.resolve(new Response(buildSyntheticSourceMap(), { status: 200 }));
    }) as unknown as typeof fetch);
    const cache = createSourceMapCache({ fetcher: fetchSpy as unknown as typeof fetch, maxEntries: 2 });
    await resolveFrames([{ file: "https://x.test/a.js", line: 1, column: 14 }], 40, cache);
    await resolveFrames([{ file: "https://x.test/b.js", line: 1, column: 14 }], 40, cache);
    await resolveFrames([{ file: "https://x.test/c.js", line: 1, column: 14 }], 40, cache);
    // a was evicted; refetching a triggers a new fetch (4 total)
    await resolveFrames([{ file: "https://x.test/a.js", line: 1, column: 14 }], 40, cache);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    await cache.destroy();
  });

  it("respects maxFrames cap", async () => {
    const cache = createSourceMapCache({ fetcher: makeFetcher({}) });
    const frames: RawFrame[] = Array.from({ length: 100 }, (_, i) => ({
      file: `https://x.test/${i}.js`,
      line: 1,
      column: 0,
    }));
    const resolved = await resolveFrames(frames, 5, cache);
    expect(resolved).toHaveLength(5);
    await cache.destroy();
  });

  it("short-circuits when deadline has elapsed", async () => {
    const fetchSpy = vi.fn(makeFetcher({}));
    const cache = createSourceMapCache({ fetcher: fetchSpy as unknown as typeof fetch });
    // deadline in the past — should not fetch at all
    const resolved = await resolveFrames(
      [{ file: "https://x.test/x.js", line: 1, column: 0 }],
      40,
      cache,
      { deadlineMs: Date.now() - 1000 },
    );
    expect(resolved[0]?.source_mapped).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    await cache.destroy();
  });

  it("falls back to raw when consumer returns null source for the position", async () => {
    // Map covers only column 14; column 9999 is unmapped → should keep raw.
    const fetcher = makeFetcher({
      "https://x.test/partial.js.map": { status: 200, body: buildSyntheticSourceMap() },
    });
    const cache = createSourceMapCache({ fetcher });
    const resolved = await resolveFrames(
      [{ file: "https://x.test/partial.js", line: 99, column: 9999 }],
      40,
      cache,
    );
    expect(resolved[0]?.source_mapped).toBe(false);
    expect(resolved[0]?.file).toBe("https://x.test/partial.js");
    await cache.destroy();
  });

  it("size() reflects entry count including cached failures", async () => {
    const fetcher = makeFetcher({
      "https://x.test/ok.js.map": { status: 200, body: buildSyntheticSourceMap() },
    });
    const cache = createSourceMapCache({ fetcher });
    expect(cache.size()).toBe(0);
    await resolveFrames([{ file: "https://x.test/ok.js", line: 1, column: 14 }], 40, cache);
    expect(cache.size()).toBe(1);
    await resolveFrames([{ file: "https://x.test/missing.js", line: 1, column: 14 }], 40, cache);
    expect(cache.size()).toBe(2);
    await cache.destroy();
    expect(cache.size()).toBe(0);
  });
});
