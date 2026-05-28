// v0.14.0 — best-effort source-map resolver for console-errors stack frames.
//
// Strategy:
//   1. Each raw stack frame carries a script URL (e.g.,
//      "https://app.eleet.ai/assets/chunk-ABC.js"). We attempt to fetch
//      "<scriptUrl>.map" once per script URL, parse it as a v3 source map,
//      and translate (generated line, column) → (original file, line, column,
//      function?).
//   2. Result is best-effort: any failure (HTTP non-2xx, parse error, fetch
//      timeout, deadline elapsed) keeps the raw frame and stamps
//      `source_mapped: false`. The check NEVER fails because of source-map
//      issues — that would punish consumers for shipping minified bundles.
//   3. A bounded per-run cache (default 10 maps, 10MB total) keeps repeat
//      hits to the same script free. SourceMapConsumer instances must be
//      destroyed to free WASM memory (`cache.destroy()` after use).
//
// This module has zero global state. Callers pass a cache they manage.

import { SourceMapConsumer, type RawSourceMap } from "source-map";

/**
 * A single stack frame as parsed from an error.stack string. `file` is the
 * script URL when the engine had one (the common case for browser bundles);
 * for `eval` / inline frames it may be a synthetic identifier.
 */
export interface RawFrame {
  file: string;
  line: number;
  column?: number;
  function?: string;
  /** Original "at ..." text the frame was parsed from; useful for diagnostic logging. */
  raw?: string;
}

/**
 * A frame after resolution. `source_mapped: true` means we successfully
 * translated through a `.map` file; otherwise the frame is the raw form
 * verbatim. The shape matches the published `StackFrame` schema (modulo
 * the optional `raw` field which doesn't make it to the wire).
 */
export interface ResolvedFrame {
  file: string;
  line: number;
  column?: number;
  function?: string;
  source_mapped?: boolean;
}

export interface SourceMapCacheOpts {
  /** Cap on distinct script URLs cached. Default 10. */
  maxEntries?: number;
  /** Cap on total raw .map bytes cached. Default 10MiB. */
  maxTotalBytes?: number;
  /** Per-fetch timeout. Default 5000ms. */
  fetchTimeoutMs?: number;
  /** Test injection point for fetch. Default global fetch. */
  fetcher?: typeof fetch;
  /** Optional structured logger; if absent, failures are silent. */
  onResolveFailure?: (scriptUrl: string, reason: string) => void;
}

export interface SourceMapCache {
  /**
   * Returns a cached SourceMapConsumer for `scriptUrl`, or null if the
   * `.map` could not be fetched/parsed. Subsequent calls for the same URL
   * return the cached result (including cached failures — we don't retry).
   * If `deadlineMs` is provided and `Date.now() >= deadlineMs`, the call
   * short-circuits to null without fetching.
   */
  get(scriptUrl: string, deadlineMs?: number): Promise<SourceMapConsumer | null>;
  /** Frees WASM allocations held by all cached consumers. Call once per run. */
  destroy(): Promise<void>;
  /** Diagnostic: number of cache entries (hits + cached failures). */
  size(): number;
}

const DEFAULT_MAX_ENTRIES = 10;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 5000;

interface CacheEntry {
  consumer: SourceMapConsumer | null;
  bytes: number;
}

export function createSourceMapCache(opts: SourceMapCacheOpts = {}): SourceMapCache {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = opts.maxTotalBytes ?? DEFAULT_MAX_BYTES;
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const fetcher = opts.fetcher ?? globalThis.fetch.bind(globalThis);
  const onFailure = opts.onResolveFailure;

  // Insertion-ordered Map gives us LRU-by-recent-insert semantics. We touch
  // entries on read to bump them to the front of eviction order.
  const cache = new Map<string, CacheEntry>();
  let totalBytes = 0;

  async function fetchMap(
    scriptUrl: string,
    deadlineMs?: number,
  ): Promise<{ json: RawSourceMap; bytes: number } | null> {
    const mapUrl = `${scriptUrl}.map`;
    const controller = new AbortController();
    const remainingMs = deadlineMs !== undefined ? deadlineMs - Date.now() : fetchTimeoutMs;
    if (remainingMs <= 0) return null;
    const timeoutMs = Math.min(remainingMs, fetchTimeoutMs);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetcher(mapUrl, { signal: controller.signal });
      if (!res.ok) {
        onFailure?.(scriptUrl, `http_${res.status}`);
        return null;
      }
      const text = await res.text();
      const bytes = text.length;
      let json: RawSourceMap;
      try {
        json = JSON.parse(text) as RawSourceMap;
      } catch {
        onFailure?.(scriptUrl, "invalid_json");
        return null;
      }
      // Minimal v3 sourcemap shape check. We don't enforce 'sources' presence
      // because some maps inline sourcesContent and rely on default mappings.
      if (typeof json.version !== "number" && typeof json.version !== "string") {
        onFailure?.(scriptUrl, "missing_version");
        return null;
      }
      return { json, bytes };
    } catch (e: unknown) {
      const reason = (e as Error & { name?: string }).name === "AbortError" ? "timeout" : "fetch_error";
      onFailure?.(scriptUrl, reason);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function evictOldestUntilFits(incomingBytes: number): void {
    while (cache.size >= maxEntries || totalBytes + incomingBytes > maxBytes) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      if (oldest === undefined) break;
      cache.delete(oldestKey);
      totalBytes -= oldest.bytes;
      void oldest.consumer?.destroy();
      if (cache.size === 0) break;
    }
  }

  return {
    async get(scriptUrl: string, deadlineMs?: number): Promise<SourceMapConsumer | null> {
      const cached = cache.get(scriptUrl);
      if (cached !== undefined) {
        // Touch: re-insert to move to MRU position.
        cache.delete(scriptUrl);
        cache.set(scriptUrl, cached);
        return cached.consumer;
      }
      const fetched = await fetchMap(scriptUrl, deadlineMs);
      if (fetched === null) {
        // Cache the failure with zero bytes so we don't retry.
        evictOldestUntilFits(0);
        cache.set(scriptUrl, { consumer: null, bytes: 0 });
        return null;
      }
      let consumer: SourceMapConsumer;
      try {
        consumer = await new SourceMapConsumer(fetched.json);
      } catch {
        onFailure?.(scriptUrl, "consumer_init_failed");
        evictOldestUntilFits(0);
        cache.set(scriptUrl, { consumer: null, bytes: 0 });
        return null;
      }
      evictOldestUntilFits(fetched.bytes);
      cache.set(scriptUrl, { consumer, bytes: fetched.bytes });
      totalBytes += fetched.bytes;
      return consumer;
    },
    async destroy(): Promise<void> {
      for (const entry of cache.values()) {
        try {
          entry.consumer?.destroy();
        } catch {
          // best-effort: source-map may throw if already destroyed.
        }
      }
      cache.clear();
      totalBytes = 0;
    },
    size(): number {
      return cache.size;
    },
  };
}

export interface ResolveFramesOpts {
  /** Hard deadline (Date.now()-style ms). Frames after the deadline keep raw form. */
  deadlineMs?: number;
}

/**
 * Resolves up to `maxFrames` frames against the cache. Frames that can't be
 * resolved (no .map served, line/column unknown to the consumer, deadline
 * elapsed) are returned in raw form with `source_mapped: false`. Never throws.
 */
export async function resolveFrames(
  frames: RawFrame[],
  maxFrames: number,
  cache: SourceMapCache,
  opts: ResolveFramesOpts = {},
): Promise<ResolvedFrame[]> {
  const sliced = frames.slice(0, Math.max(0, maxFrames));
  const out: ResolvedFrame[] = [];
  for (const f of sliced) {
    const consumer = await cache.get(f.file, opts.deadlineMs);
    if (consumer === null) {
      out.push(rawFallback(f));
      continue;
    }
    let resolved: { source: string | null; line: number | null; column: number | null; name: string | null };
    try {
      resolved = consumer.originalPositionFor({ line: f.line, column: f.column ?? 0 });
    } catch {
      out.push(rawFallback(f));
      continue;
    }
    if (resolved.source === null || resolved.line === null) {
      out.push(rawFallback(f));
      continue;
    }
    const mapped: ResolvedFrame = {
      file: resolved.source,
      line: resolved.line,
      source_mapped: true,
    };
    if (resolved.column !== null) mapped.column = resolved.column;
    const fn = resolved.name ?? f.function;
    if (fn !== undefined) mapped.function = fn;
    out.push(mapped);
  }
  return out;
}

function rawFallback(f: RawFrame): ResolvedFrame {
  // exactOptionalPropertyTypes — omit undefined-valued keys instead of setting.
  const out: ResolvedFrame = { file: f.file, line: f.line, source_mapped: false };
  if (f.column !== undefined) out.column = f.column;
  if (f.function !== undefined) out.function = f.function;
  return out;
}
