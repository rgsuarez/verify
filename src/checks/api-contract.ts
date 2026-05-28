import SwaggerParser from "@apidevtools/swagger-parser";
import { z } from "zod";

import type { ApiContractConfig, ApiProbe, Issue } from "../schemas.js";
import { openApiSchemaToZod, type OpenApiSchema } from "../util/openapi-to-zod.js";
import { deriveServerOrigin as deriveServerOriginUtil } from "../util/origin.js";
import { withInfraRetry } from "../util/retry.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * Validate deployed API endpoints against their OpenAPI contract.
 *
 * For each probe: perform the HTTP request, assert status matches the
 * declared response set (or explicit expect_status), and when a response
 * schema exists for that status, validate the JSON body against it via the
 * zod adapter. Missing/unvalidatable schemas degrade gracefully — probe
 * still runs, response still surfaces, just no shape validation.
 *
 * Tier P1: a broken backend contract is a top-of-tier regression — the
 * frontend can look green while every API call is 500ing.
 */
export const apiContract: Check = {
  id: "api-contract",
  tier: "P1",
  viewport_agnostic: true,
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.api?.contracts ?? [];
    if (cfg.length === 0) {
      return emptyResult(apiContract.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const issues: Issue[] = [];
    let suppressed = 0;
    let probesRun = 0;
    const pageOrigin = (() => {
      try {
        return new URL(ctx.page.url()).origin;
      } catch {
        return manifest.envs[Object.keys(manifest.envs)[0]!]?.base_url ?? "";
      }
    })();

    for (const contract of cfg) {
      let spec: OpenApiDoc;
      try {
        const loaded = await withInfraRetry(() => SwaggerParser.dereference(contract.spec_url), {
          label: `api-contract.load:${contract.spec_url}`,
          ...(ctx.retryBudget !== undefined ? { budget: ctx.retryBudget } : {}),
        });
        spec = loaded as OpenApiDoc;
      } catch (e: unknown) {
        const msg = `could not load OpenAPI spec '${contract.spec_url}': ${e instanceof Error ? e.message : String(e)}`;
        const sup = matchSuppression(manifest, apiContract.id, route, viewport, msg);
        if (sup.matched) {
          suppressed += 1;
        } else {
          issues.push({ route, message: msg, severity: "error" });
        }
        continue;
      }

      const probeOrigin = contract.base_url ?? deriveServerOrigin(spec) ?? pageOrigin;
      if (probeOrigin.length === 0) {
        issues.push({
          route,
          message: `no base_url resolvable for contract '${contract.spec_url}' (spec has no servers[], manifest has no base_url)`,
          severity: "error",
        });
        continue;
      }

      for (const probe of contract.probes) {
        probesRun += 1;
        const issuesForProbe = await runProbe({
          origin: probeOrigin,
          probe,
          spec,
          headers: contract.headers ?? {},
          route,
          viewport,
          manifest,
          matchSup: (msg) => matchSuppression(manifest, apiContract.id, route, viewport, msg),
          onSuppressed: () => {
            suppressed += 1;
          },
        });
        issues.push(...issuesForProbe);
      }
    }

    const duration = Math.round(performance.now() - start);
    const failed = issues.some((i) => i.severity === "error");
    const status = issues.length === 0 && probesRun === 0 ? "SKIP" : failed ? "FAIL" : "PASS";
    const result = emptyResult(apiContract.id, status, issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    result.details = { probes_run: probesRun, contracts: cfg.length };
    return result;
  },
};

interface ProbeInput {
  origin: string;
  probe: ApiProbe;
  spec: OpenApiDoc;
  headers: Record<string, string>;
  route: string;
  viewport: "desktop" | "mobile";
  manifest: unknown;
  matchSup: (msg: string) => { matched: true; reason: string } | { matched: false };
  onSuppressed: () => void;
}

async function runProbe(input: ProbeInput): Promise<Issue[]> {
  const { origin, probe, spec, headers, route, viewport, matchSup, onSuppressed } = input;
  const method = probe.method.toUpperCase();
  const url = origin + probe.path;
  const expectStatus = probe.expect_status ?? 200;
  const issues: Issue[] = [];

  const init: RequestInit = { method, headers: { ...headers } };
  if (probe.body !== undefined && method !== "GET" && method !== "HEAD") {
    init.body = typeof probe.body === "string" ? probe.body : JSON.stringify(probe.body);
    (init.headers as Record<string, string>)["content-type"] ??= "application/json";
  }

  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (e: unknown) {
    const msg = `${method} ${probe.path} — fetch failed: ${e instanceof Error ? e.message : String(e)}`;
    const sup = matchSup(msg);
    if (sup.matched) onSuppressed();
    else issues.push({ route, message: msg, severity: "error" });
    return issues;
  }

  if (res.status !== expectStatus) {
    const msg = `${method} ${probe.path} — expected status ${expectStatus}, got ${res.status}`;
    const sup = matchSup(msg);
    if (sup.matched) onSuppressed();
    else issues.push({ route, message: msg, severity: "error" });
    return issues; // shape-validating a wrong-status response adds noise
  }

  // Resolve response schema from spec for this status code.
  const schemaForStatus = resolveResponseSchema(spec, probe.path, method, res.status);
  if (schemaForStatus === undefined) {
    // No schema declared — pass-through. Status-only check already succeeded.
    return issues;
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("json")) {
    // Spec declared a JSON schema but the response isn't JSON — that's a contract violation.
    const msg = `${method} ${probe.path} — declared response is JSON but content-type='${contentType}'`;
    const sup = matchSup(msg);
    if (sup.matched) onSuppressed();
    else issues.push({ route, message: msg, severity: "error" });
    return issues;
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch (e: unknown) {
    const msg = `${method} ${probe.path} — response not parseable as JSON: ${e instanceof Error ? e.message : String(e)}`;
    const sup = matchSup(msg);
    if (sup.matched) onSuppressed();
    else issues.push({ route, message: msg, severity: "error" });
    return issues;
  }

  const zodSchema = openApiSchemaToZod(schemaForStatus);
  const validation = zodSchema.safeParse(body);
  if (!validation.success) {
    const first = validation.error.issues[0];
    const path = first?.path.join(".") ?? "(root)";
    const reason = first?.message ?? "shape mismatch";
    const msg = `${method} ${probe.path} — response shape violates spec at \`${path}\`: ${reason}`;
    const sup = matchSup(msg);
    if (sup.matched) onSuppressed();
    else issues.push({ route, message: msg, severity: "error" });
  }
  void viewport;
  void z;
  return issues;
}

interface OpenApiDoc {
  openapi?: string;
  swagger?: string;
  servers?: Array<{ url: string }>;
  paths?: Record<
    string,
    Record<
      string,
      {
        responses?: Record<string, { content?: Record<string, { schema?: OpenApiSchema }> }>;
      }
    >
  >;
  [key: string]: unknown;
}

function deriveServerOrigin(spec: OpenApiDoc): string | undefined {
  return deriveServerOriginUtil(spec);
}

function resolveResponseSchema(
  spec: OpenApiDoc,
  path: string,
  method: string,
  status: number,
): OpenApiSchema | undefined {
  const pathItem = spec.paths?.[path];
  if (pathItem === undefined) return undefined;
  const op = pathItem[method.toLowerCase()];
  if (op === undefined) return undefined;
  const responses = op.responses ?? {};
  const key = String(status);
  const resp = responses[key] ?? responses[key.replace(/\d$/, "X")] ?? responses["default"];
  if (resp === undefined) return undefined;
  const content = resp.content ?? {};
  const jsonKey = Object.keys(content).find((k) => k.includes("json"));
  if (jsonKey === undefined) return undefined;
  return content[jsonKey]?.schema;
}

export type { ApiContractConfig, ApiProbe };
