import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { corsPreflight } from "../../../src/checks/cors-preflight.js";
import type { CheckContext } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";
import {
  startCorsPreflightFixture,
  type CorsPreflightFixtureServer,
} from "../../integration/helpers/cors-preflight-fixture.js";

const silentLogger = createLogger({ stream: "none" });

function makeCtx(): CheckContext {
  return {
    page: {} as CheckContext["page"],
    consoleMessages: [],
    consoleEvents: [],
    networkEvents: [],
    logger: silentLogger,
    evidenceDir: "/tmp/verify-test",
    firstInteractionAt: null,
    markInteraction: () => {},
    now: () => new Date("2026-04-24T00:00:00Z"),
  };
}

function makeManifest(opts: {
  apiBaseUrl?: string;
  cors_preflight?: Manifest["expectations"] extends infer T
    ? T extends { cors_preflight?: infer C }
      ? C
      : never
    : never;
  enabled?: boolean;
}): Manifest {
  return {
    version: "1",
    project_id: "fixture",
    envs: {
      prod: {
        base_url: "https://app.example.com",
        ...(opts.apiBaseUrl !== undefined ? { api_base_url: opts.apiBaseUrl } : {}),
      },
    },
    routes: ["/"],
    viewports: ["desktop"],
    ...(opts.cors_preflight !== undefined
      ? { expectations: { cors_preflight: opts.cors_preflight } }
      : {}),
    // Stash _active_env the way orchestrator does.
  } as Manifest;
}

function withActiveEnv(m: Manifest, env: string): Manifest {
  (m as Manifest & { _active_env?: string })._active_env = env;
  return m;
}

let fixture: CorsPreflightFixtureServer;

beforeAll(async () => {
  fixture = await startCorsPreflightFixture("good");
});

afterAll(async () => {
  await fixture?.close();
});

describe("cors-preflight — basic shape", () => {
  it("SKIPs when expectations.cors_preflight is undefined", async () => {
    const ctx = makeCtx();
    const m = withActiveEnv(makeManifest({}), "prod");
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("SKIPs when expectations.cors_preflight.enabled === false", async () => {
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          enabled: false,
          probes: [
            {
              name: "p1",
              web_origin: "https://app.example.com",
              api_url: `${fixture.url}/anything`,
              method: "POST",
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("SKIPs when _active_env is missing on the manifest", async () => {
    const ctx = makeCtx();
    const m = makeManifest({
      cors_preflight: {
        probes: [
          { name: "p", web_origin: "https://app.example.com", api_url: `${fixture.url}/x`, method: "POST" },
        ],
      },
    });
    // Don't stash _active_env.
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("declares P1 + viewport_agnostic", () => {
    expect(corsPreflight.tier).toBe("P1");
    expect(corsPreflight.viewport_agnostic).toBe(true);
  });
});

describe("cors-preflight — classification ladder", () => {
  it("PASS when fixture is in 'good' mode", async () => {
    fixture.setMode("good");
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          probes: [
            {
              name: "good-probe",
              web_origin: "https://app.example.com",
              api_url: `${fixture.url}/v1/anything`,
              method: "POST",
              headers: ["authorization", "content-type"],
              expect: { access_control_allow_methods_contains: ["POST"], access_control_allow_headers_contains: ["authorization"] },
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toEqual([]);
  });

  it("FAIL with `http_method_any_captures_options` on 405 + Allow:GET,POST (the eleet-esign footgun)", async () => {
    fixture.setMode("any-method-405");
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          probes: [
            {
              name: "signer-create",
              web_origin: "https://app.example.com",
              api_url: `${fixture.url}/v1/signer/create`,
              method: "POST",
              headers: ["authorization", "content-type"],
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("FAIL");
    // Tier is stamped by the orchestrator (runCheckSafely), not the check itself —
    // covered by the "declares P1" test above.
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.message).toContain("405");
    expect(result.issues[0]?.message).toContain("HttpMethod.ANY");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe(
      "http_method_any_captures_options",
    );
  });

  it("FAIL with `acao_missing` when preflight is 204 but no ACAO header", async () => {
    fixture.setMode("acao-missing");
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          probes: [
            {
              name: "no-acao",
              web_origin: "https://app.example.com",
              api_url: `${fixture.url}/x`,
              method: "POST",
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe("acao_missing");
  });

  it("FAIL with `origin_not_in_allowlist` when ACAO doesn't match request origin", async () => {
    fixture.setMode("acao-mismatch");
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          probes: [
            {
              name: "wrong-origin",
              web_origin: "https://app.example.com",
              api_url: `${fixture.url}/x`,
              method: "POST",
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe("origin_not_in_allowlist");
    expect(result.issues[0]?.message).toContain("https://other.example");
  });

  it("FAIL with `acam_missing_method` when ACAM doesn't include required method", async () => {
    fixture.setMode("acam-missing");
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          probes: [
            {
              name: "no-post",
              web_origin: "https://app.example.com",
              api_url: `${fixture.url}/x`,
              method: "POST",
              expect: { access_control_allow_methods_contains: ["POST"] },
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe("acam_missing_method");
    expect(result.issues[0]?.message).toContain("POST");
  });

  it("FAIL with `acah_missing_header` when ACAH doesn't include required header (case-insensitive)", async () => {
    fixture.setMode("acah-missing");
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          probes: [
            {
              name: "no-csrf",
              web_origin: "https://app.example.com",
              api_url: `${fixture.url}/x`,
              method: "POST",
              expect: {
                access_control_allow_methods_contains: ["POST"],
                access_control_allow_headers_contains: ["X-CSRF-Token"],
              },
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe("acah_missing_header");
    expect(result.issues[0]?.message?.toLowerCase()).toContain("x-csrf-token");
  });

  it("FAIL with `gateway_unreachable` when api_url is unreachable", async () => {
    const ctx = makeCtx();
    // Point at a port nothing is listening on.
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          probes: [
            {
              name: "dead",
              web_origin: "https://app.example.com",
              api_url: "http://127.0.0.1:1/dead",
              method: "POST",
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe("gateway_unreachable");
  });
});

describe("cors-preflight — template substitution", () => {
  it("substitutes {env.base_url} in web_origin", async () => {
    fixture.setMode("good");
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          probes: [
            {
              name: "tmpl",
              web_origin: "{env.base_url}",
              api_url: `${fixture.url}/x`,
              method: "POST",
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    // good mode echoes request origin into ACAO; if substitution worked, ACAO === envs.prod.base_url.
    expect(result.status).toBe("PASS");
  });

  it("substitutes {env.api_base_url} in api_url", async () => {
    fixture.setMode("good");
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        apiBaseUrl: fixture.url,
        cors_preflight: {
          probes: [
            {
              name: "tmpl-api",
              web_origin: "https://app.example.com",
              api_url: "{env.api_base_url}/v1/x",
              method: "POST",
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("FAILs cleanly when {env.api_base_url} template is unresolved (env doesn't declare api_base_url)", async () => {
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          probes: [
            {
              name: "unresolved",
              web_origin: "https://app.example.com",
              api_url: "{env.api_base_url}/v1/x",
              method: "POST",
            },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("template did not resolve");
  });
});

describe("cors-preflight — multi-probe rollup", () => {
  it("multiple probes: worst-of classification surfaces first-failed root cause", async () => {
    fixture.setMode("any-method-405");
    const ctx = makeCtx();
    const m = withActiveEnv(
      makeManifest({
        cors_preflight: {
          probes: [
            { name: "p1", web_origin: "https://app.example.com", api_url: `${fixture.url}/a`, method: "POST" },
            { name: "p2", web_origin: "https://app.example.com", api_url: `${fixture.url}/b`, method: "POST" },
          ],
        },
      }),
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues).toHaveLength(2);
    expect((result.details as { observed_signals: unknown[] }).observed_signals).toHaveLength(2);
  });
});

describe("cors-preflight — suppressions", () => {
  it("matchSuppression integration suppresses by pattern + counts", async () => {
    fixture.setMode("any-method-405");
    const ctx = makeCtx();
    const m = withActiveEnv(
      {
        ...makeManifest({
          cors_preflight: {
            probes: [
              { name: "suppressed", web_origin: "https://app.example.com", api_url: `${fixture.url}/x`, method: "POST" },
            ],
          },
        }),
        suppressions: [
          {
            check_id: "cors-preflight",
            pattern: "suppressed",
            reason: "fixture probe is intentionally broken; we're testing the suppression path",
          },
        ],
      },
      "prod",
    );
    const result = await corsPreflight.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.suppressed_issue_count).toBe(1);
  });
});
