import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * Default required header set. These are the baseline CISO/SOC 2 audit
 * expectations. `content-security-policy` is intentionally NOT default-required
 * because (a) many mature sites still set CSP via `<meta>`, (b) strict CSP is a
 * migration project for most teams — blocking adoption on day-1 is wrong. Opt
 * in via `expectations.security_headers.csp_mode: "strict"` or add it to
 * `required` explicitly.
 */
const DEFAULT_REQUIRED = [
  "strict-transport-security",
  "x-frame-options",
  "x-content-type-options",
  "referrer-policy",
  "permissions-policy",
] as const;

/**
 * One-line operator-facing rationale per header. When a finding surfaces,
 * the `why this matters` text becomes the message tail so the operator
 * understands severity without a deep dive.
 */
const HEADER_RATIONALE: Record<string, string> = {
  "strict-transport-security": "browsers may downgrade to HTTP on cache refresh without HSTS",
  "x-frame-options": "site may be embedded in attacker iframes (clickjacking) without this",
  "x-content-type-options": "missing this lets browsers MIME-sniff (can execute wrong content type)",
  "referrer-policy": "URLs with tokens may leak in Referer header to third parties",
  "permissions-policy": "camera/mic/geolocation can be invoked by embedded content without opt-in",
  "content-security-policy": "no CSP means injected scripts run with full page permissions",
};

// Threat model for stripping `Server` / `X-Powered-By` is version disclosure
// (CVE-mappable), not presence of a vendor identifier. Bare vendor strings
// like `CloudFront`, `cloudflare`, `Kestrel` reveal no version surface and
// are already trivially observable via DNS / TLS / `via` / `x-amz-cf-*`.
// A dotted numeric component (`\d+\.\d+...`) is the signal that maps to a CVE.
function isVersionBearing(value: string): boolean {
  return /\b\d+(\.\d+)+/.test(value);
}

/**
 * security-headers — validates main-document response headers against a
 * policy. Reuses the already-captured `page.on('response')` data from the
 * runner's context capture — no extra HTTP roundtrip.
 *
 * Tier P1: headers are enterprise-procurement-critical. Missing HSTS is the
 * kind of finding a SOC 2 auditor flags before any functional QA.
 */
export const securityHeaders: Check = {
  id: "security-headers",
  tier: "P1",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.expectations?.security_headers ?? {};
    const required = new Set((cfg.required ?? DEFAULT_REQUIRED).map((h) => h.toLowerCase()));
    const forbidden = new Set((cfg.forbidden ?? ["x-powered-by", "server"]).map((h) => h.toLowerCase()));
    const cspMode = cfg.csp_mode ?? "advisory";

    // Find the main-document response — the first response whose request URL
    // exactly matches the page URL (post-redirect). If not found, SKIP with
    // a clear reason — this can happen on about:blank or failed nav.
    const pageUrl = ctx.page.url();
    const mainDoc = ctx.networkEvents.find((ev) => ev.response !== null && ev.request.url() === pageUrl);
    if (mainDoc === undefined || mainDoc.response === null) {
      return emptyResult(
        securityHeaders.id,
        "SKIP",
        [
          {
            route,
            viewport,
            message: "main-document response not captured — skipping security-headers check",
            severity: "warning",
          },
        ],
        Math.round(performance.now() - start),
      );
    }

    const headers: Record<string, string> = {};
    try {
      // Playwright's headers() returns a promise of a case-insensitive-ish
      // record; normalize to lowercase keys for deterministic matching.
      const raw = await mainDoc.response.allHeaders();
      for (const [k, v] of Object.entries(raw)) headers[k.toLowerCase()] = v;
    } catch (e: unknown) {
      return emptyResult(
        securityHeaders.id,
        "ERROR",
        [
          {
            route,
            viewport,
            message: `could not read response headers: ${e instanceof Error ? e.message : String(e)}`,
            severity: "error",
          },
        ],
        Math.round(performance.now() - start),
      );
    }

    const issues: Issue[] = [];
    let suppressed = 0;

    // Missing required headers → error. HSTS with short max-age gets a separate
    // sub-finding because "set but weak" is different from "not set at all."
    for (const header of required) {
      if (headers[header] === undefined) {
        const rationale = HEADER_RATIONALE[header] ?? "required by expectations.security_headers.required";
        const msg = `missing required response header '${header}' — ${rationale}`;
        const sup = matchSuppression(manifest, securityHeaders.id, route, viewport, msg);
        if (sup.matched) {
          suppressed += 1;
          continue;
        }
        issues.push({ route, viewport, message: msg, severity: "error" });
      } else if (header === "strict-transport-security") {
        // Validate HSTS max-age ≥ 1 year (31536000) — industry baseline.
        const maxAge = /max-age=(\d+)/i.exec(headers[header] ?? "");
        const seconds = maxAge?.[1] !== undefined ? Number.parseInt(maxAge[1], 10) : 0;
        if (seconds < 31_536_000) {
          const msg = `HSTS max-age=${seconds} < 31536000 (1y) — preload submission requires 1y minimum`;
          const sup = matchSuppression(manifest, securityHeaders.id, route, viewport, msg);
          if (sup.matched) suppressed += 1;
          else issues.push({ route, viewport, message: msg, severity: "warning" });
        }
      }
    }

    // Forbidden headers — two-tier classification for `server` + `x-powered-by`:
    // version-bearing values are real fingerprint leaks (P1 error); bare vendor
    // identifiers (CloudFront, cloudflare, Kestrel) close no attack path and
    // surface as warnings. Consumer-declared forbidden headers retain
    // error-on-presence — if a consumer listed it, they meant it.
    for (const header of forbidden) {
      const value = headers[header];
      if (value === undefined) continue;

      const isFingerprintCandidate = header === "server" || header === "x-powered-by";
      const versionBearing = isFingerprintCandidate ? isVersionBearing(value) : true;

      const msg = versionBearing
        ? `forbidden response header '${header}' present (value: ${value}) — leaks version identifier (CVE-mappable)`
        : `response header '${header}' present (value: ${value}) — bare vendor identifier, not a fingerprint leak; informational only`;

      const sup = matchSuppression(manifest, securityHeaders.id, route, viewport, msg);
      if (sup.matched) {
        suppressed += 1;
        continue;
      }

      issues.push({
        route,
        viewport,
        message: msg,
        severity: versionBearing ? "error" : "warning",
      });
    }

    // CSP — mode-dependent.
    if (
      headers["content-security-policy"] === undefined &&
      headers["content-security-policy-report-only"] === undefined
    ) {
      const msg = "no Content-Security-Policy (header or meta) detected";
      const sup = matchSuppression(manifest, securityHeaders.id, route, viewport, msg);
      if (sup.matched) {
        suppressed += 1;
      } else {
        issues.push({
          route,
          viewport,
          message: msg,
          severity: cspMode === "strict" ? "error" : "warning",
        });
      }
    }

    const duration = Math.round(performance.now() - start);
    const failed = issues.some((i) => i.severity === "error");
    const result = emptyResult(securityHeaders.id, failed ? "FAIL" : "PASS", issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    result.details = {
      headers_observed: Object.keys(headers).length,
      required_count: required.size,
      forbidden_count: forbidden.size,
      csp_mode: cspMode,
    };
    return result;
  },
};
