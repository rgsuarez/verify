import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiContract } from "../../../src/checks/api-contract.js";
import type { CheckContext } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

const baseManifest: Manifest = {
  version: "1",
  project_id: "test",
  envs: { prod: { base_url: "https://api.test" } },
  routes: ["/"],
  viewports: ["desktop"],
};

function makeCtx(): CheckContext {
  return {
    page: { url: () => "https://api.test/" } as Page,
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: [],
    logger: silentLogger,
    evidenceDir: "/tmp",
    now: () => new Date("2026-04-15T10:00:00Z"),
  };
}

const inlineSpec = {
  openapi: "3.1.0",
  info: { title: "test", version: "1.0.0" },
  servers: [{ url: "https://api.test" }],
  paths: {
    "/health": {
      get: {
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status"],
                  properties: { status: { type: "string", enum: ["ok", "degraded"] } },
                  additionalProperties: false,
                },
              },
            },
          },
        },
      },
    },
  },
};

// Mock swagger-parser to return the inline spec verbatim (avoid network IO).
vi.mock("@apidevtools/swagger-parser", () => ({
  default: {
    dereference: vi.fn(async () => inlineSpec),
  },
}));

describe("check: api-contract", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn() as unknown as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("SKIPs when no api.contracts are configured", async () => {
    const result = await apiContract.run(makeCtx(), baseManifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues).toHaveLength(0);
  });

  it("PASSes when probe status matches and response shape conforms", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response(JSON.stringify({ status: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const manifest: Manifest = {
      ...baseManifest,
      api: {
        contracts: [
          { spec_url: "https://api.test/openapi.json", probes: [{ method: "GET", path: "/health" }] },
        ],
      },
    };
    const result = await apiContract.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(0);
    expect(result.details?.probes_run).toBe(1);
  });

  it("FAILs when status mismatches expected", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response(JSON.stringify({ status: "ok" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
    const manifest: Manifest = {
      ...baseManifest,
      api: {
        contracts: [
          {
            spec_url: "https://api.test/openapi.json",
            probes: [{ method: "GET", path: "/health", expect_status: 200 }],
          },
        ],
      },
    };
    const result = await apiContract.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("expected status 200, got 500");
  });

  it("FAILs when response body violates the response schema", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response(JSON.stringify({ status: "unknown" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const manifest: Manifest = {
      ...baseManifest,
      api: {
        contracts: [
          { spec_url: "https://api.test/openapi.json", probes: [{ method: "GET", path: "/health" }] },
        ],
      },
    };
    const result = await apiContract.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toMatch(/shape violates spec/);
  });

  it("FAILs when declared JSON response is returned with non-JSON content-type", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    const manifest: Manifest = {
      ...baseManifest,
      api: {
        contracts: [
          { spec_url: "https://api.test/openapi.json", probes: [{ method: "GET", path: "/health" }] },
        ],
      },
    };
    const result = await apiContract.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("declared response is JSON but content-type");
  });

  it("suppressions silence expected contract mismatches", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response(JSON.stringify({ status: "unknown" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const manifest: Manifest = {
      ...baseManifest,
      api: {
        contracts: [
          { spec_url: "https://api.test/openapi.json", probes: [{ method: "GET", path: "/health" }] },
        ],
      },
      suppressions: [
        {
          check_id: "api-contract",
          pattern: "shape violates spec",
          reason: "spec is out of date pending rewrite — tracked in verify#999",
        },
      ],
    };
    const result = await apiContract.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.suppressed_issue_count).toBe(1);
  });
});
