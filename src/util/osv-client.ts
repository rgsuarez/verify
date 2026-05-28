import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { withInfraRetry, type RetryBudget } from "./retry.js";

/**
 * Minimal OSV.dev client. No SDK — Node 20+ built-in fetch is enough.
 *
 * OSV.dev is the right vendor:
 *   - No auth required.
 *   - Used by GitHub Security Advisories, npm, Google's OSS-Fuzz.
 *   - Comprehensive npm coverage; format is stable and documented.
 *   - Batch endpoint /v1/querybatch (1000 queries per call).
 *   - Detail endpoint /v1/vulns/{id} for full severity + fix info.
 *
 * Caching strategy:
 *   - Key: SHA-256 of (sorted package list + max_severity + ignore_dev).
 *   - Stored at: <cache_dir>/<key>.json.
 *   - TTL: 24h (caller decides; this module just exposes mtime).
 */

export type CveSeverity = "critical" | "high" | "medium" | "low";

const SEVERITY_ORDER: Record<CveSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/** True iff `actual` is at-or-above the `gate` severity (lower index = more severe). */
export function severityAtLeast(actual: CveSeverity, gate: CveSeverity): boolean {
  return SEVERITY_ORDER[actual] <= SEVERITY_ORDER[gate];
}

export interface OsvQueryPackage {
  name: string;
  version: string;
}

interface OsvBatchVuln {
  id: string;
  modified?: string;
}

interface OsvBatchResult {
  vulns?: OsvBatchVuln[];
}

interface OsvBatchResponse {
  results: OsvBatchResult[];
}

export interface OsvVulnDetails {
  id: string;
  summary?: string;
  details?: string;
  aliases?: string[];
  severity?: Array<{ type: string; score: string }>;
  database_specific?: { severity?: string };
  affected?: Array<{
    package?: { ecosystem?: string; name?: string };
    ranges?: Array<{ type: string; events: Array<{ introduced?: string; fixed?: string }> }>;
  }>;
  references?: Array<{ type: string; url: string }>;
}

export interface OsvFinding {
  package: OsvQueryPackage;
  vuln: OsvVulnDetails;
  severity: CveSeverity;
  fix_version: string | null;
}

const OSV_BATCH_LIMIT = 1000;
const OSV_BASE = "https://api.osv.dev";

/**
 * Query OSV.dev in batches of up to OSV_BATCH_LIMIT and return per-package
 * vulnerability ID lists. Wraps each batch in withInfraRetry — transient
 * network failures are retried once with backoff.
 *
 * Throws on any final non-2xx so the caller can SKIP-with-warning.
 */
export async function queryOsvBatch(
  packages: OsvQueryPackage[],
  opts: { budget?: RetryBudget; fetchImpl?: typeof fetch } = {},
): Promise<Array<{ package: OsvQueryPackage; vuln_ids: string[] }>> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const out: Array<{ package: OsvQueryPackage; vuln_ids: string[] }> = [];

  for (let i = 0; i < packages.length; i += OSV_BATCH_LIMIT) {
    const chunk = packages.slice(i, i + OSV_BATCH_LIMIT);
    const body = JSON.stringify({
      queries: chunk.map((p) => ({ package: { name: p.name, ecosystem: "npm" }, version: p.version })),
    });

    const res = await withInfraRetry(
      () =>
        fetchFn(`${OSV_BASE}/v1/querybatch`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      {
        label: `osv.querybatch:${chunk.length} pkgs`,
        ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
      },
    );

    if (!res.ok) {
      throw new OsvUnreachableError(`OSV /v1/querybatch returned HTTP ${res.status}`);
    }
    let parsed: OsvBatchResponse;
    try {
      parsed = (await res.json()) as OsvBatchResponse;
    } catch (e: unknown) {
      throw new OsvUnreachableError(
        `OSV /v1/querybatch returned non-JSON: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (!Array.isArray(parsed.results) || parsed.results.length !== chunk.length) {
      throw new OsvUnreachableError(`OSV /v1/querybatch returned malformed shape (expected ${chunk.length} results)`);
    }
    for (let j = 0; j < chunk.length; j += 1) {
      const pkg = chunk[j]!;
      const vulns = parsed.results[j]?.vulns ?? [];
      out.push({ package: pkg, vuln_ids: vulns.map((v) => v.id) });
    }
  }
  return out;
}

/**
 * Fetch full vulnerability details for a single OSV id. Used to extract
 * severity + fix_version after the batch endpoint returns IDs only.
 *
 * Throws OsvUnreachableError on non-2xx so caller can SKIP-with-warning.
 */
export async function fetchOsvVuln(
  id: string,
  opts: { budget?: RetryBudget; fetchImpl?: typeof fetch } = {},
): Promise<OsvVulnDetails> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const res = await withInfraRetry(() => fetchFn(`${OSV_BASE}/v1/vulns/${encodeURIComponent(id)}`), {
    label: `osv.vuln:${id}`,
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
  });
  if (!res.ok) {
    throw new OsvUnreachableError(`OSV /v1/vulns/${id} returned HTTP ${res.status}`);
  }
  return (await res.json()) as OsvVulnDetails;
}

export class OsvUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OsvUnreachableError";
  }
}

/**
 * Extract a normalized severity bucket from an OSV vuln. Prefers
 * database_specific.severity (already a bucket string), falls back to
 * computing from CVSS v3 base score, defaults to "medium" on inconclusive
 * input.
 */
export function severityFromOsv(v: OsvVulnDetails): CveSeverity {
  // GitHub's OSV mirror uses "MODERATE" where CVSS uses "medium" — normalize.
  const bucketRaw = v.database_specific?.severity?.toLowerCase();
  const bucket = bucketRaw === "moderate" ? "medium" : bucketRaw;
  if (bucket === "critical" || bucket === "high" || bucket === "medium" || bucket === "low") {
    return bucket;
  }

  const cvss = v.severity?.find((s) => s.type === "CVSS_V3" || s.type === "CVSS_V4" || s.type === "CVSS_V2");
  if (cvss !== undefined) {
    const score = parseCvssScore(cvss.score);
    if (score !== null) return scoreToSeverity(score);
  }
  return "medium"; // safe default — surfaces but doesn't FAIL by default
}

function parseCvssScore(vector: string): number | null {
  // Vector strings sometimes embed the base score: "CVSS:3.1/AV:N/.../9.8" or "9.8"
  // We accept either: a bare number OR a slash-delimited vector with a trailing score.
  const trimmed = vector.trim();
  const direct = Number.parseFloat(trimmed);
  if (!Number.isNaN(direct) && direct >= 0 && direct <= 10) return direct;
  const trailing = /(?:^|\/)(\d+(?:\.\d+)?)\s*$/.exec(trimmed);
  if (trailing !== null) {
    const n = Number.parseFloat(trailing[1]!);
    if (!Number.isNaN(n) && n >= 0 && n <= 10) return n;
  }
  return null;
}

function scoreToSeverity(score: number): CveSeverity {
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  if (score >= 4) return "medium";
  return "low";
}

/**
 * Extract the lowest fixed version across an OSV vuln's `affected[]` ranges
 * (npm ecosystem only). Returns null if no fix is published.
 */
export function fixVersionFromOsv(v: OsvVulnDetails): string | null {
  const fixes: string[] = [];
  for (const aff of v.affected ?? []) {
    if (aff.package?.ecosystem?.toLowerCase() !== "npm") continue;
    for (const range of aff.ranges ?? []) {
      for (const ev of range.events ?? []) {
        if (typeof ev.fixed === "string" && ev.fixed.length > 0) fixes.push(ev.fixed);
      }
    }
  }
  if (fixes.length === 0) return null;
  // Return the smallest semver-ish (string-sorted is good enough for the message)
  fixes.sort();
  return fixes[0]!;
}

/**
 * Compute a deterministic cache key over the inputs that change a CVE-scan
 * result: the (alphabetically sorted) package list + the manifest knobs.
 */
export function cveCacheKey(input: {
  packages: OsvQueryPackage[];
  max_severity: CveSeverity;
  ignore_dev: boolean;
  ignore_cves: string[];
}): string {
  const h = createHash("sha256");
  h.update(`max_severity=${input.max_severity};ignore_dev=${input.ignore_dev}\n`);
  for (const pkg of input.packages) h.update(`${pkg.name}@${pkg.version}\n`);
  for (const id of [...input.ignore_cves].sort()) h.update(`ignore=${id}\n`);
  return h.digest("hex");
}

/**
 * Read a cached CVE scan result if present and younger than `max_age_ms`.
 * Returns null on miss / stale / read-error (fail-open: cache is an
 * optimization, not a correctness requirement).
 */
export async function readCveCache(cacheDir: string, key: string, max_age_ms: number): Promise<OsvFinding[] | null> {
  const path = join(cacheDir, `${key}.json`);
  try {
    const st = await stat(path);
    if (Date.now() - st.mtimeMs > max_age_ms) return null;
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as OsvFinding[];
  } catch {
    return null;
  }
}

/**
 * Write a CVE scan result to the cache. Best-effort — failures are silent
 * (caller should not fail a check because the cache write didn't land).
 */
export async function writeCveCache(cacheDir: string, key: string, findings: OsvFinding[]): Promise<void> {
  const path = join(cacheDir, `${key}.json`);
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(findings), "utf8");
  } catch {
    // Best effort — silent.
  }
}
