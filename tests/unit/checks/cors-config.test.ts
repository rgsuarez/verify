import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { corsConfig } from "../../../src/checks/cors-config.js";
import type { CheckContext } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

interface ServerResponse {
  status: number;
  headers: Record<string, string>;
}

let originalFetch: typeof fetch;

beforeEach(() => {
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
});

function setServer(handler: (url: string, init: RequestInit) => ServerResponse | Promise<ServerResponse>): void {
  global.fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const result = await handler(u, init ?? {});
    return new Response(null, { status: result.status, headers: result.headers });
  }) as typeof fetch;
}

interface FakePageOpts {
  pageUrl: string;
  /** What page.evaluate() should resolve to. Use to simulate browser-side fetch results. */
  evaluateResult?: { ok: boolean; status: number; error: string | null };
}

function makeCtx(opts: FakePageOpts): CheckContext {
  const evaluateFn = async (): Promise<{ ok: boolean; status: number; error: string | null }> => {
    if (opts.evaluateResult === undefined) return { ok: true, status: 200, error: null };
    return opts.evaluateResult;
  };
  const page: Partial<Page> = {
    url: () => opts.pageUrl,
    evaluate: evaluateFn as Page["evaluate"],
  };
  return {
    page: page as Page,
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: [],
    logger: silentLogger,
    evidenceDir: "/tmp",
    now: () => new Date("2026-04-18T10:00:00Z"),
  };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "test",
  envs: { prod: { base_url: "https://web.x.test" } },
  routes: ["/"],
  viewports: ["desktop"],
};

const apiManifest: Manifest = {
  ...baseManifest,
  api: {
    contracts: [
      {
        spec_url: "https://example.com/openapi.json",
        base_url: "https://api.x.test",
        probes: [
          { method: "POST", path: "/v1/auth/login", expect_status: 200 },
          { method: "GET", path: "/v1/health" },
        ],
      },
    ],
  },
};

describe("check: cors-config", () => {
  it("SKIP when no api.contracts is declared", async () => {
    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("SKIP when expectations.cors.enabled is false", async () => {
    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const manifest: Manifest = { ...apiManifest, expectations: { cors: { enabled: false } } };
    const result = await corsConfig.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("SKIP when api origin matches web origin (same-origin doesn't need CORS)", async () => {
    const sameOriginManifest: Manifest = {
      ...baseManifest,
      api: {
        contracts: [
          {
            spec_url: "x",
            base_url: "https://web.x.test", // same as web origin
            probes: [{ method: "POST", path: "/api/login" }],
          },
        ],
      },
    };
    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, sameOriginManifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("warns and SKIPs when cors.enabled=true but no api.contracts", async () => {
    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const manifest: Manifest = { ...baseManifest, expectations: { cors: { enabled: true } } };
    const result = await corsConfig.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues[0]?.severity).toBe("warning");
    expect(result.issues[0]?.message).toContain("no api.contracts");
  });

  it("PASS on a fully-conforming CORS config", async () => {
    setServer((_url, init) => {
      // both probes look valid: legitimate + malicious. Server allowlist-based, not reflective.
      const origin = (init.headers as Record<string, string>)["origin"];
      if (origin === "https://web.x.test") {
        return {
          status: 204,
          headers: {
            "access-control-allow-origin": "https://web.x.test",
            "access-control-allow-methods": "GET, POST, PUT, DELETE",
            "access-control-allow-headers": "authorization, content-type, x-csrf-token",
          },
        };
      }
      // malicious origin → server rejects
      return { status: 204, headers: {} };
    });

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, apiManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(0);
  });

  it("FAIL when server has no CORS middleware (no ACAO)", async () => {
    // Mirrors the shiftscheduler bug exactly.
    setServer(() => ({ status: 204, headers: {} }));

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, apiManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    const acaoMissing = result.issues.find((i) => i.message.includes("no CORS middleware"));
    expect(acaoMissing).toBeDefined();
    expect(acaoMissing?.severity).toBe("error");
  });

  it("FAIL when server reflects arbitrary Origin (Probe B catches the bypass)", async () => {
    setServer((_url, init) => {
      const origin = (init.headers as Record<string, string>)["origin"] ?? "";
      // Server reflects whatever Origin it sees — Probe A would PASS, but Probe B catches it.
      return {
        status: 204,
        headers: {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "POST",
          "access-control-allow-headers": "authorization, content-type",
        },
      };
    });

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, apiManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    const reflection = result.issues.find((i) => i.message.includes("reflects arbitrary"));
    expect(reflection).toBeDefined();
    expect(reflection?.severity).toBe("error");
  });

  it("FAIL when ACAO is '*' AND ACAC is true (spec-violating combination)", async () => {
    setServer(() => ({
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-headers": "authorization, content-type",
      },
    }));

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, apiManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues.some((i) => i.message.includes("ACAO is '*' but Access-Control-Allow-Credentials"))).toBe(true);
  });

  it("FAIL when Access-Control-Allow-Methods missing required POST", async () => {
    setServer(() => ({
      status: 204,
      headers: {
        "access-control-allow-origin": "https://web.x.test",
        "access-control-allow-methods": "GET",
        "access-control-allow-headers": "authorization, content-type",
      },
    }));

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, apiManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues.some((i) => i.message.includes("missing required method 'POST'"))).toBe(true);
  });

  it("FAIL when Access-Control-Allow-Headers missing 'authorization'", async () => {
    setServer(() => ({
      status: 204,
      headers: {
        "access-control-allow-origin": "https://web.x.test",
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "content-type",
      },
    }));

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, apiManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues.some((i) => i.message.includes("missing required header 'authorization'"))).toBe(true);
  });

  it("FAIL when preflight returns non-2xx (4xx/5xx)", async () => {
    setServer(() => ({ status: 405, headers: {} }));

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, apiManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues.some((i) => i.message.includes("HTTP 405"))).toBe(true);
  });

  it("Probe C: surfaces a CORS error from the in-page fetch", async () => {
    // Server has good headers — Probe A + B PASS — but page.evaluate reports a CORS error.
    // (Unrealistic combo in real life, but isolates Probe C's path in the test.)
    setServer((_url, init) => {
      const origin = (init.headers as Record<string, string>)["origin"];
      if (origin === "https://web.x.test") {
        return {
          status: 204,
          headers: {
            "access-control-allow-origin": "https://web.x.test",
            "access-control-allow-methods": "POST",
            "access-control-allow-headers": "authorization, content-type",
          },
        };
      }
      return { status: 204, headers: {} };
    });

    const ctx = makeCtx({
      pageUrl: "https://web.x.test/",
      evaluateResult: {
        ok: false,
        status: 0,
        error: "Failed to fetch — has been blocked by CORS policy",
      },
    });
    const result = await corsConfig.run(ctx, apiManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    const corsErr = result.issues.find((i) => i.message.includes("in-browser fetch"));
    expect(corsErr).toBeDefined();
    expect(corsErr?.message).toContain("blocked by CORS");
  });

  it("Probe C: skipped when skip_browser_probe is true", async () => {
    setServer((_url, init) => {
      const origin = (init.headers as Record<string, string>)["origin"];
      if (origin === "https://web.x.test") {
        return {
          status: 204,
          headers: {
            "access-control-allow-origin": "https://web.x.test",
            "access-control-allow-methods": "POST",
            "access-control-allow-headers": "authorization, content-type",
          },
        };
      }
      return { status: 204, headers: {} };
    });

    const ctx = makeCtx({
      pageUrl: "https://web.x.test/",
      evaluateResult: {
        ok: false,
        status: 0,
        error: "Failed to fetch — has been blocked by CORS policy",
      },
    });
    const manifest: Manifest = {
      ...apiManifest,
      expectations: { cors: { skip_browser_probe: true } },
    };
    const result = await corsConfig.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("FAIL when ACAO doesn't match expected web origin", async () => {
    setServer(() => ({
      status: 204,
      headers: {
        "access-control-allow-origin": "https://wrong-allowlist.example",
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "authorization, content-type",
      },
    }));

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, apiManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues.some((i) => i.message.includes("expected one of"))).toBe(true);
  });

  it("PASS when ACAO matches a manifest-specified allowed_origin_pattern (array form)", async () => {
    setServer((_url, init) => {
      const origin = (init.headers as Record<string, string>)["origin"];
      if (origin === "https://web.x.test") {
        return {
          status: 204,
          headers: {
            "access-control-allow-origin": "https://staging.x.test",
            "access-control-allow-methods": "POST",
            "access-control-allow-headers": "authorization, content-type",
          },
        };
      }
      return { status: 204, headers: {} };
    });

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const manifest: Manifest = {
      ...apiManifest,
      expectations: {
        cors: { allowed_origin_pattern: ["https://web.x.test", "https://staging.x.test"] },
      },
    };
    const result = await corsConfig.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("PASS when ACAO is '*' and ACAC is absent", async () => {
    setServer(() => ({
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-headers": "authorization, content-type",
      },
    }));

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const result = await corsConfig.run(ctx, apiManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("respects custom required_methods + required_headers", async () => {
    setServer((_url, init) => {
      const origin = (init.headers as Record<string, string>)["origin"];
      if (origin === "https://web.x.test") {
        return {
          status: 204,
          headers: {
            "access-control-allow-origin": "https://web.x.test",
            "access-control-allow-methods": "GET, POST, DELETE",
            "access-control-allow-headers": "authorization, content-type, x-csrf-token",
          },
        };
      }
      return { status: 204, headers: {} };
    });

    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const manifest: Manifest = {
      ...apiManifest,
      expectations: {
        cors: { required_methods: ["DELETE"], required_headers: ["x-csrf-token"] },
      },
    };
    const result = await corsConfig.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("honors suppressions", async () => {
    setServer(() => ({ status: 204, headers: {} }));
    const ctx = makeCtx({ pageUrl: "https://web.x.test/" });
    const manifest: Manifest = {
      ...apiManifest,
      suppressions: [
        {
          check_id: "cors-config",
          pattern: "no CORS middleware",
          reason: "API CORS rolling out next deploy (INFRA-77) — not a real risk this week",
        },
      ],
    };
    const result = await corsConfig.run(ctx, manifest, "/", "desktop");
    expect(result.suppressed_issue_count).toBeGreaterThan(0);
  });
});
