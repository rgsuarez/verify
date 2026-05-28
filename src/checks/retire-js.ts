import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Issue } from "../schemas.js";
import {
  getRetireDbVersion,
  loadRetireRepo,
  type RetireFinding,
  RetireRepoUnavailableError,
  scanScriptContent,
  type RetireSeverity,
} from "../util/retire-scan.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * Frontend JS library CVE scan via retire.js. Complements the shipped
 * `dependency-cve` check (which scans package-lock.json via OSV.dev) by
 * inspecting the JavaScript libraries actually loaded in the browser —
 * including CDN-pinned and third-party-embedded scripts (Stripe.js, GA,
 * Cognito Hosted UI, GTM, chat widgets) that bypass the package manager
 * entirely.
 *
 * Severity threshold semantics (mirrors accessibility.ts):
 *   - findings AT OR ABOVE threshold → error issues (count toward FAIL)
 *   - findings BELOW threshold → warning issues (visible, non-blocking)
 * Default threshold is "high" — medium/low surface as advisory only.
 *
 * `ignore_libs[]` is a manifest-declarative scope-narrowing knob:
 *   `"ignore_libs": ["jquery@1.7.0"]` says "this lib version is intentional
 *   and tracked elsewhere". Distinct from `suppressions[]` (finding-level
 *   mute with reason). Both increment `suppressed_issue_count`.
 */

const SEVERITY_RANK: Record<RetireSeverity, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const DEFAULT_THRESHOLD: RetireSeverity = "high";
const DEFAULT_MAX_SCRIPTS_PER_ROUTE = 50;
const SCRIPT_FETCH_TIMEOUT_MS = 5_000;

interface ScannedScript {
  url: string;
  fetched: boolean;
  error?: string;
  findings: RetireFinding[];
}

export const retireJs: Check = {
  id: "retire-js",
  tier: "P0",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.expectations?.retire_js ?? {};

    if (cfg.enabled === false) {
      return emptyResult(retireJs.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const threshold = cfg.severity_threshold ?? DEFAULT_THRESHOLD;
    const thresholdRank = SEVERITY_RANK[threshold];
    const ignoreLibs = new Set(cfg.ignore_libs ?? []);
    const maxScripts = cfg.max_scripts_per_route ?? DEFAULT_MAX_SCRIPTS_PER_ROUTE;

    const scriptUrls = collectScriptUrls(ctx);
    if (scriptUrls.length === 0) {
      const result = emptyResult(retireJs.id, "SKIP", [], Math.round(performance.now() - start));
      result.details = { reason: "no scripts captured", retire_version: getRetireDbVersion() };
      return result;
    }

    const cacheDir = join(process.cwd(), ".verify-cache", "retire");
    let repo;
    let repoSource: "cache" | "network";
    let repoAgeMs: number;
    try {
      const outcome = await loadRetireRepo(cacheDir);
      repo = outcome.repo;
      repoSource = outcome.source;
      repoAgeMs = outcome.age_ms;
    } catch (e) {
      if (e instanceof RetireRepoUnavailableError) {
        const result = emptyResult(
          retireJs.id,
          "SKIP",
          [
            {
              route,
              viewport,
              message: `retire.js DB unavailable (${e.cause_message}); scan skipped this run`,
              severity: "warning",
            },
          ],
          Math.round(performance.now() - start),
        );
        result.details = { reason: "db_unavailable", retire_version: getRetireDbVersion() };
        return result;
      }
      // Unexpected error — surface as ERROR so the operator sees it.
      return emptyResult(
        retireJs.id,
        "ERROR",
        [
          {
            route,
            viewport,
            message: `retire.js DB load failed: ${e instanceof Error ? e.message : String(e)}`,
            severity: "error",
          },
        ],
        Math.round(performance.now() - start),
      );
    }

    const capped = scriptUrls.length > maxScripts;
    const toScan = scriptUrls.slice(0, maxScripts);
    const scanned: ScannedScript[] = [];

    for (const url of toScan) {
      const body = await fetchScriptBody(ctx, url);
      if (body === null) {
        scanned.push({ url, fetched: false, error: "fetch failed", findings: [] });
        continue;
      }
      try {
        const findings = scanScriptContent(body, repo);
        scanned.push({ url, fetched: true, findings });
      } catch (e) {
        // Defensive: scanFileContent should not throw on well-formed input,
        // but if a future repo-shape change breaks it, surface as ERROR.
        return emptyResult(
          retireJs.id,
          "ERROR",
          [
            {
              route,
              viewport,
              message: `retire.js scan threw on ${url}: ${e instanceof Error ? e.message : String(e)}`,
              severity: "error",
            },
          ],
          Math.round(performance.now() - start),
        );
      }
    }

    const issues: Issue[] = [];
    let suppressed = 0;
    let librariesDetected = 0;

    for (const s of scanned) {
      if (s.findings.length > 0) librariesDetected += s.findings.length;
      for (const f of s.findings) {
        const libKey = `${f.library}@${f.version}`;
        if (ignoreLibs.has(libKey)) {
          suppressed += 1;
          continue;
        }
        const cveLabel = f.cves.length > 0 ? f.cves.join(", ") : "no-CVE";
        const summary = f.summary !== "" ? ` — ${f.summary}` : "";
        const url0 = f.info_urls[0];
        const infoTail = url0 !== undefined ? ` — ${url0}` : "";
        const message = `[${f.severity}] ${libKey} — CVE: ${cveLabel}${summary}${infoTail}`;
        const sup = matchSuppression(manifest, retireJs.id, route, viewport, message);
        if (sup.matched) {
          suppressed += 1;
          continue;
        }
        const isError = SEVERITY_RANK[f.severity] >= thresholdRank;
        issues.push({
          route,
          viewport,
          message,
          location: s.url,
          severity: isError ? "error" : "warning",
        });
      }
    }

    const evidencePath = await writeEvidence(ctx.evidenceDir, route, viewport, {
      retire_version: getRetireDbVersion(),
      repo_source: repoSource,
      repo_age_ms: repoAgeMs,
      scripts: scanned,
    });

    const duration = Math.round(performance.now() - start);
    const failed = issues.some((i) => i.severity === "error");
    const result = emptyResult(retireJs.id, failed ? "FAIL" : "PASS", issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    if (evidencePath !== null) result.evidence = { scan_report: evidencePath };
    result.details = {
      retire_version: getRetireDbVersion(),
      scripts_scanned: scanned.length,
      scripts_capped: capped,
      libraries_detected: librariesDetected,
      vulnerabilities_total: scanned.reduce((acc, s) => acc + s.findings.length, 0),
      threshold,
      repo_source: repoSource,
      repo_age_ms: repoAgeMs,
    };
    return result;
  },
};

/**
 * Collect distinct same-or-cross-origin JS script URLs that returned 200.
 * Cross-origin is intentional: Stripe.js / GA / Cognito are cross-origin and
 * are exactly what this check exists to protect.
 */
function collectScriptUrls(ctx: {
  networkEvents: ReadonlyArray<{
    request: { resourceType: () => string; url: () => string };
    response: { status: () => number } | null;
    failed: boolean;
  }>;
}): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const ev of ctx.networkEvents) {
    if (ev.failed) continue;
    if (ev.response === null) continue;
    if (ev.response.status() !== 200) continue;
    if (ev.request.resourceType() !== "script") continue;
    const url = ev.request.url();
    if (seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

async function fetchScriptBody(
  ctx: { page: { evaluate: <T>(fn: (arg: string) => Promise<T>, arg: string) => Promise<T> } },
  url: string,
): Promise<string | null> {
  try {
    return await Promise.race([
      ctx.page.evaluate(async (u: string): Promise<string | null> => {
        try {
          const r = await fetch(u);
          if (!r.ok) return null;
          return await r.text();
        } catch {
          return null;
        }
      }, url),
      new Promise<string | null>((_, reject) => {
        setTimeout(() => reject(new Error("script-fetch timeout")), SCRIPT_FETCH_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  }
}

async function writeEvidence(
  evidenceDir: string,
  route: string,
  viewport: string,
  payload: unknown,
): Promise<string | null> {
  const slug = route.replace(/[^a-zA-Z0-9_-]/g, "_") || "root";
  const relPath = join("retire-js", `${slug}-${viewport}.json`);
  const absPath = join(evidenceDir, relPath);
  try {
    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, JSON.stringify(payload, null, 2), "utf8");
    return relPath;
  } catch {
    return null;
  }
}
