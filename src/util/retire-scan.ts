import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import * as retire from "retire";
import type { Hasher, Repository } from "retire/lib/types.js";

/**
 * Wrapper around retire.js v5 programmatic API. The check itself
 * (src/checks/retire-js.ts) consumes only this module — it never imports
 * `retire` directly. Future upstream API drift only breaks this wrapper.
 *
 * retire.js v5 does NOT bundle the signature DB; it's fetched from
 * https://raw.githubusercontent.com/RetireJS/retire.js/master/repository/jsrepository-v5.json
 * at runtime. We cache a copy locally per-consumer (24h TTL, mirrors the
 * dependency-cve / OSV cache convention). Network unreachable + no cached
 * copy → RetireRepoUnavailableError; the check should SKIP, not FAIL —
 * transient API errors are not the consumer's responsibility.
 */

const REPO_URL = "https://raw.githubusercontent.com/RetireJS/retire.js/master/repository/jsrepository-v5.json";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

const SHA1_HASHER: Hasher = {
  sha1: (data: string): string => createHash("sha1").update(data).digest("hex"),
};

export type RetireSeverity = "critical" | "high" | "medium" | "low" | "none";

export interface RetireFinding {
  library: string;
  version: string;
  severity: RetireSeverity;
  cves: string[];
  summary: string;
  info_urls: string[];
  cwes: string[];
}

export interface RepoLoadOutcome {
  repo: Repository;
  age_ms: number;
  source: "cache" | "network";
}

export class RetireRepoUnavailableError extends Error {
  readonly cause_message: string;
  constructor(causeMessage: string) {
    super(`retire.js signature DB unavailable: ${causeMessage}`);
    this.name = "RetireRepoUnavailableError";
    this.cause_message = causeMessage;
  }
}

/**
 * Load the retire.js signature DB. Cache-first (24h TTL); on miss/stale,
 * fetch from upstream. On network failure with a stale cache present,
 * use the stale cache and surface `age_ms` so the caller can decide.
 */
export async function loadRetireRepo(cacheDir: string): Promise<RepoLoadOutcome> {
  const cachePath = join(cacheDir, "jsrepository-v5.json");

  try {
    const st = await stat(cachePath);
    const age = Date.now() - st.mtimeMs;
    if (age < CACHE_TTL_MS) {
      const text = await readFile(cachePath, "utf8");
      return { repo: parseRepo(text), age_ms: age, source: "cache" };
    }
  } catch {
    // cache miss — fall through to network fetch
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(REPO_URL, { signal: controller.signal });
    if (!res.ok) {
      const stale = await readStaleCache(cachePath);
      if (stale !== null) {
        return { repo: parseRepo(stale), age_ms: Number.MAX_SAFE_INTEGER, source: "cache" };
      }
      throw new RetireRepoUnavailableError(`HTTP ${res.status} ${res.statusText}`);
    }
    const text = await res.text();
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, text, "utf8");
    return { repo: parseRepo(text), age_ms: 0, source: "network" };
  } catch (e) {
    if (e instanceof RetireRepoUnavailableError) throw e;
    const stale = await readStaleCache(cachePath);
    if (stale !== null) {
      return { repo: parseRepo(stale), age_ms: Number.MAX_SAFE_INTEGER, source: "cache" };
    }
    throw new RetireRepoUnavailableError(e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
}

async function readStaleCache(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

function parseRepo(text: string): Repository {
  // retire.replaceVersion() expands `§§version§§` placeholders into version-regex
  // patterns; the result is still JSON text. Parse to the typed Repository shape.
  const replaced = retire.replaceVersion(text);
  return JSON.parse(replaced) as Repository;
}

/**
 * Scan a single script body against the signature DB. Returns one finding
 * per (library, vulnerability) pair. Empty array = clean (or library not
 * matched at all — retire silently no-ops on unrecognized content).
 */
export function scanScriptContent(content: string, repo: Repository): RetireFinding[] {
  const components = retire.scanFileContent(content, repo, SHA1_HASHER);
  const findings: RetireFinding[] = [];
  for (const c of components) {
    if (!c.vulnerabilities || c.vulnerabilities.length === 0) continue;
    for (const v of c.vulnerabilities) {
      findings.push({
        library: c.component,
        version: c.version,
        severity: v.severity,
        cves: v.identifiers.CVE ?? [],
        summary: v.identifiers.summary ?? "",
        info_urls: v.info,
        cwes: v.cwe ?? [],
      });
    }
  }
  return findings;
}

export function getRetireDbVersion(): string {
  return retire.version;
}
