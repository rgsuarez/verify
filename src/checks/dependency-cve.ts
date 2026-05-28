import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import type { Issue } from "../schemas.js";
import { extractPackages, LockfileParseError, readLockfile } from "../util/lockfile.js";
import {
  cveCacheKey,
  fetchOsvVuln,
  fixVersionFromOsv,
  type OsvFinding,
  OsvUnreachableError,
  type OsvQueryPackage,
  type OsvVulnDetails,
  queryOsvBatch,
  readCveCache,
  severityAtLeast,
  severityFromOsv,
  writeCveCache,
  type CveSeverity,
} from "../util/osv-client.js";
import type { RetryBudget } from "../util/retry.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * Supply-chain CVE audit. Reads the consumer's package-lock.json from cwd,
 * batches queries to OSV.dev, and surfaces vulnerabilities filtered by
 * manifest-declared severity threshold.
 *
 * Tier P0 by default — known CVEs in production are security incidents.
 * Consumers with a separate Dependabot/Renovate pipeline can downgrade via
 * tier_overrides.
 *
 * Conservative defaults:
 *   - Auto-enabled when package-lock.json exists at cwd; SKIP otherwise.
 *   - max_severity: "high" (critical+high FAIL, medium WARN, low ignored).
 *   - ignore_dev: true (devDependencies excluded — assumed not in prod).
 *   - 24h cache (key = hash of lockfile + filter knobs).
 *   - Network unreachable → SKIP with warning, NOT FAIL (transient API
 *     errors are not the consumer's responsibility).
 */

const DEFAULT_MAX_SEVERITY: CveSeverity = "high";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export const dependencyCve: Check = {
  id: "dependency-cve",
  tier: "P0",
  viewport_agnostic: true,
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.expectations?.dependency_cve ?? {};

    if (cfg.enabled === false) {
      return emptyResult(dependencyCve.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const cwd = process.cwd();
    const lockfilePath = resolve(cwd, cfg.lockfile_path ?? "package-lock.json");

    if (!existsSync(lockfilePath)) {
      const msg = `dependency-cve requires package-lock.json at '${lockfilePath}' — run 'npm install' to generate, or set 'expectations.dependency_cve.lockfile_path'`;
      return emptyResult(
        dependencyCve.id,
        "SKIP",
        [{ route, viewport, message: msg, severity: "warning" }],
        Math.round(performance.now() - start),
      );
    }

    let packages: OsvQueryPackage[];
    let totalParsed: number;
    try {
      const lockfile = await readLockfile(lockfilePath);
      const all = extractPackages(lockfile);
      totalParsed = all.length;
      const ignoreDev = cfg.ignore_dev !== false;
      packages = all.filter((p) => !ignoreDev || !p.dev_only).map((p) => ({ name: p.name, version: p.version }));
    } catch (e: unknown) {
      const msg =
        e instanceof LockfileParseError
          ? `dependency-cve: lockfile parse failed at '${e.path}': ${e.message}`
          : `dependency-cve: lockfile read failed: ${e instanceof Error ? e.message : String(e)}`;
      return emptyResult(
        dependencyCve.id,
        "ERROR",
        [{ route, viewport, message: msg, severity: "error" }],
        Math.round(performance.now() - start),
      );
    }

    if (packages.length === 0) {
      const empty = emptyResult(dependencyCve.id, "PASS", [], Math.round(performance.now() - start));
      empty.details = {
        packages_total: totalParsed,
        packages_scanned: 0,
        vulnerabilities_total: 0,
        errors: 0,
        warnings: 0,
        max_severity: cfg.max_severity ?? DEFAULT_MAX_SEVERITY,
        cache_hit: false,
        lockfile_path: lockfilePath,
      };
      return empty;
    }

    const maxSeverity = cfg.max_severity ?? DEFAULT_MAX_SEVERITY;
    const ignoreCves = cfg.ignore_cves ?? [];
    const cacheDir = join(cwd, ".verify-cache", "cve");
    const cacheKey = cveCacheKey({
      packages,
      max_severity: maxSeverity,
      ignore_dev: cfg.ignore_dev !== false,
      ignore_cves: ignoreCves,
    });

    let findings: OsvFinding[] | null = await readCveCache(cacheDir, cacheKey, CACHE_TTL_MS);
    const cacheHit = findings !== null;

    if (findings === null) {
      try {
        findings = await scanWithOsv(packages, ignoreCves, ctx.retryBudget);
      } catch (e: unknown) {
        if (e instanceof OsvUnreachableError) {
          const msg = `dependency-cve: OSV.dev unreachable (${e.message}); skipping this run — retry on next run`;
          return emptyResult(
            dependencyCve.id,
            "SKIP",
            [{ route, viewport, message: msg, severity: "warning" }],
            Math.round(performance.now() - start),
          );
        }
        throw e;
      }
      await writeCveCache(cacheDir, cacheKey, findings);
    }

    const issues: Issue[] = [];
    let suppressed = 0;
    let errorCount = 0;
    let warningCount = 0;

    for (const f of findings) {
      const blocking = severityAtLeast(f.severity, maxSeverity);
      const sev = blocking ? "error" : "warning";
      const fix = f.fix_version ?? "unfixed";
      const summary = (f.vuln.summary ?? f.vuln.details ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
      const msg = `dependency-cve: ${f.package.name}@${f.package.version} is vulnerable to ${f.vuln.id} (severity: ${f.severity}, fixed in: ${fix})${summary.length > 0 ? ` — ${summary}` : ""}`;
      const sup = matchSuppression(manifest, dependencyCve.id, route, viewport, msg);
      if (sup.matched) {
        suppressed += 1;
        continue;
      }
      issues.push({
        route,
        viewport,
        message: msg,
        location: `https://osv.dev/vulnerability/${encodeURIComponent(f.vuln.id)}`,
        severity: sev,
      });
      if (sev === "error") errorCount += 1;
      else warningCount += 1;
    }

    const duration = Math.round(performance.now() - start);
    const status = errorCount > 0 ? "FAIL" : "PASS";
    const result = emptyResult(dependencyCve.id, status, issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    result.details = {
      packages_total: totalParsed,
      packages_scanned: packages.length,
      vulnerabilities_total: findings.length,
      errors: errorCount,
      warnings: warningCount,
      max_severity: maxSeverity,
      cache_hit: cacheHit,
      lockfile_path: lockfilePath,
    };
    return result;
  },
};

async function scanWithOsv(
  packages: OsvQueryPackage[],
  ignoreCves: string[],
  budget: RetryBudget | undefined,
): Promise<OsvFinding[]> {
  const ignoreSet = new Set(ignoreCves);
  const batchOpts = budget !== undefined ? { budget } : {};
  const batchResults = await queryOsvBatch(packages, batchOpts);

  const findings: OsvFinding[] = [];
  // Resolve full vuln details only for the packages with hits — keep API
  // load minimal. Deduplicate vuln IDs across packages (a single CVE may
  // affect many) but report each package occurrence as a distinct finding.
  const detailsCache = new Map<string, OsvVulnDetails>();

  for (const result of batchResults) {
    for (const id of result.vuln_ids) {
      if (ignoreSet.has(id)) continue;
      let details = detailsCache.get(id);
      if (details === undefined) {
        const fetchOpts = budget !== undefined ? { budget } : {};
        details = await fetchOsvVuln(id, fetchOpts);
        detailsCache.set(id, details);
      }
      // Also honor aliases (CVE ↔ GHSA mapping) in ignore list
      const aliasHit = (details.aliases ?? []).some((a) => ignoreSet.has(a));
      if (aliasHit) continue;

      findings.push({
        package: result.package,
        vuln: details,
        severity: severityFromOsv(details),
        fix_version: fixVersionFromOsv(details),
      });
    }
  }
  return findings;
}
