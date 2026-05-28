import SwaggerParser from "@apidevtools/swagger-parser";

import type { ApiContractConfig, Issue, Manifest, Viewport } from "../schemas.js";
import { compareOrigins, deriveServerOrigin } from "../util/origin.js";
import type { RetryBudget } from "../util/retry.js";
import { withInfraRetry } from "../util/retry.js";
import type { Check, CheckContext } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * Cross-origin request policy verification.
 *
 * Three probes per cross-origin contract:
 *   A — Legitimate Origin preflight: OPTIONS from web origin, asserts
 *       Access-Control-* headers permit the requested method/headers.
 *   B — Malicious Origin preflight: OPTIONS from "https://malicious.example"
 *       (RFC 2606 reserved TLD; cannot collide with a real customer).
 *       Asserts the server does NOT echo arbitrary origins.
 *   C — Real-browser fetch: in-page page.evaluate(() => fetch(api, ...)).
 *       Captures the exact DevTools error message the user would see.
 *
 * Auto-enabled when manifest.api.contracts has an origin different from
 * env's base_url. SKIP otherwise. Tier P1 — broken cross-origin auth is
 * one click away from being P0; consumers can elevate via tier_overrides.
 */

const MALICIOUS_ORIGIN = "https://malicious.example";
const DEFAULT_REQUIRED_METHODS: readonly string[] = ["GET", "POST"];
const DEFAULT_REQUIRED_HEADERS: readonly string[] = ["authorization", "content-type"];

export const corsConfig: Check = {
  id: "cors-config",
  tier: "P1",
  viewport_agnostic: true,
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.expectations?.cors ?? {};

    if (cfg.enabled === false) {
      return emptyResult(corsConfig.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const contracts = manifest.api?.contracts ?? [];
    const webOrigin = resolveWebOrigin(ctx, manifest);
    if (webOrigin === null) {
      return emptyResult(corsConfig.id, "SKIP", [], Math.round(performance.now() - start));
    }

    if (contracts.length === 0) {
      if (cfg.enabled === true) {
        return emptyResult(
          corsConfig.id,
          "SKIP",
          [
            {
              route,
              viewport,
              message:
                "cors-config: no api.contracts[] declared — declare at least one contract to derive an API origin to probe",
              severity: "warning",
            },
          ],
          Math.round(performance.now() - start),
        );
      }
      return emptyResult(corsConfig.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const requiredMethods = (cfg.required_methods ?? DEFAULT_REQUIRED_METHODS).map((m) => m.toUpperCase());
    const requiredHeaders = (cfg.required_headers ?? DEFAULT_REQUIRED_HEADERS).map((h) => h.toLowerCase());
    const allowedOrigins = normalizeAllowedOrigins(cfg.allowed_origin_pattern, webOrigin);

    const issues: Issue[] = [];
    let suppressed = 0;
    let probedContracts = 0;
    const evidence: Record<string, unknown> = {};

    for (const contract of contracts) {
      let apiOrigin: string;
      try {
        apiOrigin = await resolveApiOrigin(contract, webOrigin, ctx.retryBudget);
      } catch (e: unknown) {
        const msg = `cors-config: could not resolve API origin for contract '${contract.spec_url}': ${e instanceof Error ? e.message : String(e)}`;
        pushIssue(issues, manifest, route, viewport, msg, "error", undefined, (n) => (suppressed += n));
        continue;
      }

      const cmp = compareOrigins(webOrigin, apiOrigin);
      if (cmp.isSameOrigin) continue; // same-origin doesn't require CORS

      const probePath = pickPreflightPath(contract);
      if (probePath === null) continue;

      probedContracts += 1;
      const probeMethod = probePath.method;
      const url = `${apiOrigin}${probePath.path}`;

      // Probe A — legitimate preflight
      const probeAResult = await runPreflight({
        url,
        origin: webOrigin,
        method: probeMethod,
        headers: requiredHeaders,
        budget: ctx.retryBudget,
        label: `cors-config.preflight-legit:${probePath.path}`,
      });
      evidence[`probeA_${probedContracts}`] = probeAResult;
      assertPreflightOk(probeAResult, {
        webOrigin,
        apiOrigin,
        probePath: probePath.path,
        requiredMethod: probeMethod,
        requiredHeaders,
        allowedOrigins,
        manifest,
        route,
        viewport,
        issues,
        onSuppressed: (n) => (suppressed += n),
      });

      // Probe B — malicious origin
      const probeBResult = await runPreflight({
        url,
        origin: MALICIOUS_ORIGIN,
        method: probeMethod,
        headers: requiredHeaders,
        budget: ctx.retryBudget,
        label: `cors-config.preflight-malicious:${probePath.path}`,
      });
      evidence[`probeB_${probedContracts}`] = probeBResult;
      assertNoOriginReflection(probeBResult, {
        webOrigin,
        apiOrigin,
        probePath: probePath.path,
        manifest,
        route,
        viewport,
        issues,
        onSuppressed: (n) => (suppressed += n),
      });

      // Probe C — in-page real-browser fetch
      if (cfg.skip_browser_probe !== true) {
        const probeCResult = await runBrowserProbe({
          ctx,
          apiUrl: url,
          method: probeMethod,
          headers: requiredHeaders,
        });
        evidence[`probeC_${probedContracts}`] = probeCResult;
        if (probeCResult.kind === "cors-error") {
          const msg = `cors-config: in-browser fetch from ${webOrigin} to ${url} threw '${probeCResult.error}'`;
          pushIssue(issues, manifest, route, viewport, msg, "error", url, (n) => (suppressed += n));
        }
      }
    }

    const duration = Math.round(performance.now() - start);
    const failed = issues.some((i) => i.severity === "error");
    const status = probedContracts === 0 ? "SKIP" : failed ? "FAIL" : "PASS";
    const result = emptyResult(corsConfig.id, status, issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    result.details = {
      web_origin: webOrigin,
      contracts_total: contracts.length,
      contracts_probed: probedContracts,
      required_methods: requiredMethods,
      required_headers: requiredHeaders,
      allowed_origins: allowedOrigins,
      probes: evidence,
    };
    return result;
  },
};

interface PreflightResult {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  fetch_error: string | null;
}

interface BrowserProbeResult {
  kind: "ok" | "cors-error" | "skipped";
  apiUrl: string;
  status?: number;
  error?: string;
}

async function runPreflight(opts: {
  url: string;
  origin: string;
  method: string;
  headers: string[];
  budget: RetryBudget | undefined;
  label: string;
}): Promise<PreflightResult> {
  const init: RequestInit = {
    method: "OPTIONS",
    headers: {
      origin: opts.origin,
      "access-control-request-method": opts.method,
      "access-control-request-headers": opts.headers.join(", "),
    },
  };
  try {
    const fetchOpts = opts.budget !== undefined ? { budget: opts.budget } : {};
    const res = await withInfraRetry(() => fetch(opts.url, init), { label: opts.label, ...fetchOpts });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    return { status: res.status, ok: res.ok, headers, fetch_error: null };
  } catch (e: unknown) {
    const errMsg = e instanceof Error ? e.message : String(e);
    return { status: 0, ok: false, headers: {}, fetch_error: errMsg };
  }
}

interface AssertOkArgs {
  webOrigin: string;
  apiOrigin: string;
  probePath: string;
  requiredMethod: string;
  requiredHeaders: string[];
  allowedOrigins: string[];
  manifest: Manifest;
  route: string;
  viewport: Viewport;
  issues: Issue[];
  onSuppressed: (n: number) => void;
}

function assertPreflightOk(result: PreflightResult, a: AssertOkArgs): void {
  if (result.fetch_error !== null) {
    const msg = `cors-config: preflight to ${a.apiOrigin}${a.probePath} could not be reached: ${result.fetch_error}`;
    pushIssue(a.issues, a.manifest, a.route, a.viewport, msg, "error", a.apiOrigin + a.probePath, a.onSuppressed);
    return;
  }

  if (result.status !== 200 && result.status !== 204) {
    const msg = `cors-config: preflight returned HTTP ${result.status}; CORS preflights must return 200 or 204 per fetch.spec.whatwg.org §4.8.5 (${a.apiOrigin}${a.probePath})`;
    pushIssue(a.issues, a.manifest, a.route, a.viewport, msg, "error", a.apiOrigin + a.probePath, a.onSuppressed);
    return;
  }

  const acao = result.headers["access-control-allow-origin"];
  if (acao === undefined) {
    const msg = `cors-config: server has no CORS middleware configured for '${a.webOrigin}' (preflight to ${a.apiOrigin}${a.probePath} returned no Access-Control-Allow-Origin header)`;
    pushIssue(a.issues, a.manifest, a.route, a.viewport, msg, "error", a.apiOrigin + a.probePath, a.onSuppressed);
    return;
  }

  const acac = (result.headers["access-control-allow-credentials"] ?? "").toLowerCase();
  if (acao === "*" && acac === "true") {
    const msg = `cors-config: ACAO is '*' but Access-Control-Allow-Credentials is 'true' — browsers reject this combination per fetch.spec.whatwg.org §3.2.2 (${a.apiOrigin}${a.probePath})`;
    pushIssue(a.issues, a.manifest, a.route, a.viewport, msg, "error", a.apiOrigin + a.probePath, a.onSuppressed);
    // Continue evaluation — the spec violation is fatal but the methods/headers
    // checks may still surface useful additional findings.
  }

  const acaoMatchesAllowed = acao === "*" || a.allowedOrigins.some((expected) => expected === acao);
  if (!acaoMatchesAllowed) {
    const msg = `cors-config: Access-Control-Allow-Origin is '${acao}' but expected one of [${a.allowedOrigins.join(", ")}] (or '*') (${a.apiOrigin}${a.probePath})`;
    pushIssue(a.issues, a.manifest, a.route, a.viewport, msg, "error", a.apiOrigin + a.probePath, a.onSuppressed);
  }

  const acam = (result.headers["access-control-allow-methods"] ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s.length > 0);
  if (!acam.includes(a.requiredMethod) && !acam.includes("*")) {
    const msg = `cors-config: Access-Control-Allow-Methods missing required method '${a.requiredMethod}' (server returned: '${result.headers["access-control-allow-methods"] ?? ""}') (${a.apiOrigin}${a.probePath})`;
    pushIssue(a.issues, a.manifest, a.route, a.viewport, msg, "error", a.apiOrigin + a.probePath, a.onSuppressed);
  }

  const acah = (result.headers["access-control-allow-headers"] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  for (const required of a.requiredHeaders) {
    if (!acah.includes(required) && !acah.includes("*")) {
      const msg = `cors-config: Access-Control-Allow-Headers missing required header '${required}' (server returned: '${result.headers["access-control-allow-headers"] ?? ""}') (${a.apiOrigin}${a.probePath})`;
      pushIssue(a.issues, a.manifest, a.route, a.viewport, msg, "error", a.apiOrigin + a.probePath, a.onSuppressed);
    }
  }
}

interface AssertReflectionArgs {
  webOrigin: string;
  apiOrigin: string;
  probePath: string;
  manifest: Manifest;
  route: string;
  viewport: Viewport;
  issues: Issue[];
  onSuppressed: (n: number) => void;
}

function assertNoOriginReflection(result: PreflightResult, a: AssertReflectionArgs): void {
  if (result.fetch_error !== null) return; // network error already attributed via probeA

  const acao = result.headers["access-control-allow-origin"];
  if (acao === undefined) return; // good — server denied the malicious origin
  if (acao === "*") return; // permissive but not specifically reflecting our malicious string
  if (acao === MALICIOUS_ORIGIN) {
    const msg = `cors-config: server reflects arbitrary Origin headers — '${MALICIOUS_ORIGIN}' was accepted as a CORS origin; configure an explicit allowlist not Origin reflection (${a.apiOrigin}${a.probePath})`;
    pushIssue(a.issues, a.manifest, a.route, a.viewport, msg, "error", a.apiOrigin + a.probePath, a.onSuppressed);
  }
}

async function runBrowserProbe(opts: {
  ctx: CheckContext;
  apiUrl: string;
  method: string;
  headers: string[];
}): Promise<BrowserProbeResult> {
  try {
    // Build a header object the page will send (all-lowercase keys for fetch()).
    const headerInit: Record<string, string> = {};
    for (const h of opts.headers) headerInit[h] = "test";

    const result = await opts.ctx.page.evaluate(
      async (input: { apiUrl: string; method: string; headers: Record<string, string> }) => {
        try {
          const init: RequestInit = { method: input.method, headers: input.headers };
          if (input.method !== "GET" && input.method !== "HEAD") init.body = "{}";
          const r = await fetch(input.apiUrl, init);
          return { ok: r.ok, status: r.status, error: null as string | null };
        } catch (e) {
          return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
        }
      },
      { apiUrl: opts.apiUrl, method: opts.method, headers: headerInit },
    );
    if (result.error !== null && /CORS|Access-Control|cross-origin/i.test(result.error)) {
      return { kind: "cors-error", apiUrl: opts.apiUrl, error: result.error };
    }
    return { kind: "ok", apiUrl: opts.apiUrl, status: result.status };
  } catch {
    // page.evaluate failed for a non-CORS reason (page closed, race) — degrade quietly
    return { kind: "skipped", apiUrl: opts.apiUrl };
  }
}

function resolveWebOrigin(ctx: CheckContext, manifest: Manifest): string | null {
  try {
    return new URL(ctx.page.url()).origin;
  } catch {
    const firstEnv = manifest.envs[Object.keys(manifest.envs)[0]!];
    if (firstEnv === undefined) return null;
    try {
      return new URL(firstEnv.base_url).origin;
    } catch {
      return null;
    }
  }
}

async function resolveApiOrigin(
  contract: ApiContractConfig,
  pageOrigin: string,
  budget: RetryBudget | undefined,
): Promise<string> {
  if (contract.base_url !== undefined) return contract.base_url;
  const fetchOpts = budget !== undefined ? { budget } : {};
  const spec = (await withInfraRetry(() => SwaggerParser.dereference(contract.spec_url), {
    label: `cors-config.spec:${contract.spec_url}`,
    ...fetchOpts,
  })) as { servers?: Array<{ url: string }> };
  return deriveServerOrigin(spec) ?? pageOrigin;
}

interface PreflightPath {
  path: string;
  method: string;
}

function pickPreflightPath(contract: ApiContractConfig): PreflightPath | null {
  // Prefer the first non-simple-method probe since simple methods (GET/HEAD)
  // may not preflight in browsers.
  const nonSimple = contract.probes.find((p) => ["POST", "PUT", "PATCH", "DELETE"].includes(p.method.toUpperCase()));
  if (nonSimple !== undefined) return { path: nonSimple.path, method: nonSimple.method.toUpperCase() };
  const first = contract.probes[0];
  if (first === undefined) return null;
  return { path: first.path, method: first.method.toUpperCase() };
}

function normalizeAllowedOrigins(allowed: string | string[] | undefined, webOrigin: string): string[] {
  if (allowed === undefined) return [webOrigin];
  if (typeof allowed === "string") return [allowed];
  return allowed.length > 0 ? allowed : [webOrigin];
}

function pushIssue(
  issues: Issue[],
  manifest: Manifest,
  route: string,
  viewport: Viewport,
  message: string,
  severity: "error" | "warning",
  location: string | undefined,
  onSuppressed: (n: number) => void,
): void {
  const sup = matchSuppression(manifest, corsConfig.id, route, viewport, message);
  if (sup.matched) {
    onSuppressed(1);
    return;
  }
  const issue: Issue = { route, viewport, message, severity };
  if (location !== undefined) issue.location = location;
  issues.push(issue);
}
