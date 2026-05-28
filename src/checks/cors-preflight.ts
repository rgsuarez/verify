// v0.14.1 — cors-preflight check.
//
// Manifest-driven OPTIONS preflight probes against API endpoints. Designed
// to catch the eleet-esign HttpMethod.ANY footgun: AWS API Gateway HTTP API
// routes registered as `HttpMethod.ANY` capture OPTIONS preflights and
// forward them to a Lambda that doesn't handle OPTIONS → 405 → browser
// blocks the cross-origin fetch. The `Access-Control-Allow-Origin` header is
// correct; only the HTTP status is wrong. cors-config (the existing check)
// derives probes from `api.contracts[]` and uses Playwright Probe C — it
// can SKIP when no `api.contracts` is configured (the eleet-esign case).
// cors-preflight closes that gap with explicit consumer-declared probes.
//
// Distinct from cors-config:
//   • Manifest-driven (cors_preflight.probes[]) instead of api.contracts-derived.
//   • Pure Node fetch — NO Playwright dependency.
//   • Per-probe explicit (web_origin, api_url, method, headers, expect) tuple
//     with template substitution against {env.base_url} and {env.api_base_url}.
//   • Pre-classifies failures into a discrete `suspected_root_cause` enum
//     stamped on `result.details` — the diagnosis prompt addendum reads it
//     verbatim so Claude doesn't second-guess the classification.
//   • viewport_agnostic: runs once per (env, probe), not per (route × viewport).
//
// Same fingerprint discipline as every other check: one finding per check
// id (failures across multiple probes roll up under that single id).

import type { CorsPreflightExpectation, EnvConfig, Issue, Manifest } from "../schemas.js";
import { withInfraRetry } from "../util/retry.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

type RootCause =
  | "http_method_any_captures_options"
  | "preflight_status_unexpected"
  | "acao_missing"
  | "origin_not_in_allowlist"
  | "acam_missing_method"
  | "acah_missing_header"
  | "gateway_unreachable";

interface ObservedSignal {
  probe: string;
  api_url: string;
  classification?: RootCause;
  status?: number;
  acao?: string | null;
  acam?: string | null;
  acah?: string | null;
  allow?: string | null;
  error?: string;
}

const DEFAULT_EXPECT_STATUS = [204, 200];

export const corsPreflight: Check = {
  id: "cors-preflight",
  tier: "P1",
  viewport_agnostic: true,
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const env = (manifest as Manifest & { _active_env?: string })._active_env;
    if (env === undefined) {
      return emptyResult(corsPreflight.id, "SKIP", [], Math.round(performance.now() - start));
    }
    const envConfig = manifest.envs[env];
    if (envConfig === undefined) {
      return emptyResult(corsPreflight.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const cfg: CorsPreflightExpectation | undefined = manifest.expectations?.cors_preflight;
    if (cfg?.enabled === false) {
      return emptyResult(corsPreflight.id, "SKIP", [], Math.round(performance.now() - start));
    }
    if (cfg === undefined || cfg.probes.length === 0) {
      // No explicit probes declared. Auto-enable from api.contracts[] would go
      // here when a future consumer needs it; for v0.14.1 we keep the surface
      // narrow — explicit probes only. SKIP cleanly.
      return emptyResult(corsPreflight.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const issues: Issue[] = [];
    const observedSignals: ObservedSignal[] = [];
    let firstSuspectedRootCause: RootCause | undefined;
    let suppressed = 0;

    const pushIssue = (message: string): void => {
      const sup = matchSuppression(manifest, corsPreflight.id, route, viewport, message);
      if (sup.matched) {
        suppressed += 1;
        return;
      }
      issues.push({ route, message, severity: "error" });
    };

    for (const probe of cfg.probes) {
      const webOrigin = substituteTemplates(probe.web_origin, envConfig);
      const apiUrl = substituteTemplates(probe.api_url, envConfig);
      const sig: ObservedSignal = { probe: probe.name, api_url: apiUrl };

      // Validate substituted URLs — unresolved templates are a manifest bug,
      // not a probe failure. Surface as a clear ERROR-class issue.
      if (webOrigin.includes("{env.")) {
        sig.error = `unresolved template in web_origin: ${probe.web_origin}`;
        observedSignals.push(sig);
        pushIssue(`cors-preflight:${probe.name} — web_origin template did not resolve: ${probe.web_origin}`);
        continue;
      }
      if (apiUrl.includes("{env.")) {
        sig.error = `unresolved template in api_url: ${probe.api_url}`;
        observedSignals.push(sig);
        pushIssue(`cors-preflight:${probe.name} — api_url template did not resolve: ${probe.api_url}`);
        continue;
      }

      const requestHeaders: Record<string, string> = {
        origin: webOrigin,
        "access-control-request-method": probe.method,
      };
      if (probe.headers !== undefined && probe.headers.length > 0) {
        requestHeaders["access-control-request-headers"] = probe.headers.join(", ");
      }

      let res: Response;
      try {
        const fetchOpts = ctx.retryBudget !== undefined ? { budget: ctx.retryBudget } : {};
        res = await withInfraRetry(() => fetch(apiUrl, { method: "OPTIONS", headers: requestHeaders }), {
          label: `cors-preflight:${probe.name}`,
          ...fetchOpts,
        });
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        sig.classification = "gateway_unreachable";
        sig.error = msg;
        firstSuspectedRootCause ??= "gateway_unreachable";
        observedSignals.push(sig);
        pushIssue(`cors-preflight:${probe.name} — gateway unreachable: ${msg}`);
        continue;
      }

      const acao = res.headers.get("access-control-allow-origin");
      const acam = (res.headers.get("access-control-allow-methods") ?? "").toLowerCase();
      const acah = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
      const allowHdr = res.headers.get("allow") ?? "";
      sig.status = res.status;
      sig.acao = acao;
      sig.acam = acam === "" ? null : acam;
      sig.acah = acah === "" ? null : acah;
      sig.allow = allowHdr === "" ? null : allowHdr;

      const expectStatus = probe.expect?.status ?? DEFAULT_EXPECT_STATUS;

      // Classification ladder — first match wins. Order is deliberate: the
      // HttpMethod.ANY footgun is checked BEFORE generic status mismatches
      // because the discrimination signal (Allow header listing enumerated
      // non-OPTIONS methods on a 405) is what makes the diagnosis high-confidence.
      if (!expectStatus.includes(res.status)) {
        const isAnyFootgun = isHttpMethodAnyFootgun(res.status, allowHdr);
        sig.classification = isAnyFootgun ? "http_method_any_captures_options" : "preflight_status_unexpected";
        firstSuspectedRootCause ??= sig.classification;
        const statusList = expectStatus.join(", ");
        const tail = isAnyFootgun ? ` — Allow=${allowHdr} (no OPTIONS — likely HttpMethod.ANY captures preflight)` : "";
        pushIssue(
          `cors-preflight:${probe.name} — preflight returned ${res.status} (expected one of ${statusList})${tail}`,
        );
        observedSignals.push(sig);
        continue;
      }

      if (acao === null) {
        sig.classification = "acao_missing";
        firstSuspectedRootCause ??= "acao_missing";
        pushIssue(`cors-preflight:${probe.name} — Access-Control-Allow-Origin missing on response`);
        observedSignals.push(sig);
        continue;
      }
      if (acao !== webOrigin) {
        sig.classification = "origin_not_in_allowlist";
        firstSuspectedRootCause ??= "origin_not_in_allowlist";
        pushIssue(
          `cors-preflight:${probe.name} — ACAO=${acao} (expected exactly ${webOrigin}; wildcards rejected for tokened/auth routes)`,
        );
        observedSignals.push(sig);
        continue;
      }

      const requiredMethods = probe.expect?.access_control_allow_methods_contains ?? [];
      const acamList = acam.split(/\s*,\s*/).filter((s) => s !== "");
      const missingMethods = requiredMethods.filter((m) => !acamList.includes(m.toLowerCase()));
      if (missingMethods.length > 0) {
        sig.classification = "acam_missing_method";
        firstSuspectedRootCause ??= "acam_missing_method";
        pushIssue(
          `cors-preflight:${probe.name} — Access-Control-Allow-Methods missing required methods: ${missingMethods.join(", ")} (server returned: ${acam || "<empty>"})`,
        );
        observedSignals.push(sig);
        continue;
      }

      const requiredHeaders = probe.expect?.access_control_allow_headers_contains ?? [];
      const acahList = acah.split(/\s*,\s*/).filter((s) => s !== "");
      const missingHeaders = requiredHeaders.filter((h) => !acahList.includes(h.toLowerCase()));
      if (missingHeaders.length > 0) {
        sig.classification = "acah_missing_header";
        firstSuspectedRootCause ??= "acah_missing_header";
        pushIssue(
          `cors-preflight:${probe.name} — Access-Control-Allow-Headers missing required headers: ${missingHeaders.join(", ")} (server returned: ${acah || "<empty>"})`,
        );
        observedSignals.push(sig);
        continue;
      }

      // No classification set → probe passed. Record the signal anyway for diagnostic completeness.
      observedSignals.push(sig);
    }

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(corsPreflight.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    if (firstSuspectedRootCause !== undefined) {
      // Pre-stamp diagnosis hints in details. The diagnosis runner cannot
      // see check.diagnosis (it overwrites), but src/diagnosis/prompt.ts
      // reads details and seeds the prompt — Claude writes the final
      // diagnosis with this classification baked in.
      result.details = {
        suspected_root_cause: firstSuspectedRootCause,
        observed_signals: observedSignals as unknown as Record<string, unknown>[],
      };
    } else if (observedSignals.length > 0) {
      result.details = { observed_signals: observedSignals as unknown as Record<string, unknown>[] };
    }
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    return result;
  },
};

/**
 * Substitute `{env.base_url}` and `{env.api_base_url}` against the active env.
 * Unresolved templates (env.api_base_url referenced when the env doesn't
 * declare it) remain literal — the caller validates and surfaces a clear error.
 */
function substituteTemplates(input: string, envConfig: EnvConfig): string {
  return input
    .replace(/\{env\.base_url\}/g, envConfig.base_url)
    .replace(/\{env\.api_base_url\}/g, envConfig.api_base_url ?? "{env.api_base_url}");
}

/**
 * Discriminate the eleet-esign HttpMethod.ANY footgun from a generic 405.
 * Heuristic: 405 response WITH an `Allow:` header listing one or more
 * enumerated non-OPTIONS methods (GET/POST/PUT/PATCH/DELETE/HEAD) AND no
 * OPTIONS in the list. Servers that legitimately reject OPTIONS (rare) AND
 * advertise enumerated methods are extremely uncommon outside this misroute.
 */
function isHttpMethodAnyFootgun(status: number, allowHeader: string): boolean {
  if (status !== 405) return false;
  if (allowHeader === "") return false;
  const tokens = allowHeader
    .toLowerCase()
    .split(/\s*,\s*/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (tokens.length === 0) return false;
  if (tokens.includes("options")) return false;
  const enumeratedMethods = new Set(["get", "post", "put", "patch", "delete", "head"]);
  return tokens.some((t) => enumeratedMethods.has(t));
}
