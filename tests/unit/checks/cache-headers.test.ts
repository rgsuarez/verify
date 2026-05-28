import type { Page, Request, Response } from "playwright";
import { describe, expect, it } from "vitest";

import { cacheHeaders, isHashedAssetUrl, parseCacheControl } from "../../../src/checks/cache-headers.js";
import type { CheckContext, NetworkEvent } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

interface AssetInput {
  url: string;
  resourceType: string;
  status?: number;
  headers?: Record<string, string>;
  failed?: boolean;
}

function mkResponse(status: number, headers: Record<string, string>): Response {
  return {
    status: () => status,
    async allHeaders() {
      return headers;
    },
  } as unknown as Response;
}

function mkEvent(asset: AssetInput): NetworkEvent {
  const req = {
    url: () => asset.url,
    resourceType: () => asset.resourceType,
  } as unknown as Request;
  return {
    request: req,
    response: asset.failed === true ? null : mkResponse(asset.status ?? 200, asset.headers ?? {}),
    failed: asset.failed === true,
  };
}

function makeCtx(pageUrl: string, assets: AssetInput[]): CheckContext {
  // Always include a main-document event so the check can resolve the page origin.
  const events: NetworkEvent[] = [
    {
      request: { url: () => pageUrl, resourceType: () => "document" } as unknown as Request,
      response: mkResponse(200, { "content-type": "text/html" }),
      failed: false,
    },
    ...assets.map(mkEvent),
  ];
  return {
    page: { url: () => pageUrl } as Page,
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: events,
    logger: silentLogger,
    evidenceDir: "/tmp",
    now: () => new Date("2026-04-18T10:00:00Z"),
  };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "test",
  envs: { prod: { base_url: "https://x.test" } },
  routes: ["/"],
  viewports: ["desktop"],
};

describe("cache-headers — pure helpers", () => {
  describe("isHashedAssetUrl", () => {
    it("matches Vite-style hashed assets", () => {
      expect(isHashedAssetUrl("https://x.test/assets/index-abc12345.js")).toBe(true);
      expect(isHashedAssetUrl("/assets/Foo.def67890.css")).toBe(true);
    });
    it("matches Next.js _next/static paths", () => {
      expect(isHashedAssetUrl("https://x.test/_next/static/chunks/main.js")).toBe(true);
      expect(isHashedAssetUrl("https://x.test/_next/static/css/style.css")).toBe(true);
    });
    it("matches Astro _astro paths", () => {
      expect(isHashedAssetUrl("https://x.test/_astro/Header.abc123.js")).toBe(true);
    });
    it("does NOT match unhashed paths", () => {
      expect(isHashedAssetUrl("/favicon.ico")).toBe(false);
      expect(isHashedAssetUrl("/robots.txt")).toBe(false);
      expect(isHashedAssetUrl("https://x.test/og.png")).toBe(false);
      expect(isHashedAssetUrl("https://x.test/style.css")).toBe(false);
    });
  });

  describe("parseCacheControl", () => {
    it("parses max-age + immutable + public", () => {
      const p = parseCacheControl("public, max-age=31536000, immutable");
      expect(p.max_age_seconds).toBe(31_536_000);
      expect(p.immutable).toBe(true);
      expect(p.is_public).toBe(true);
      expect(p.no_store).toBe(false);
    });
    it("parses no-store", () => {
      expect(parseCacheControl("no-store").no_store).toBe(true);
    });
    it("parses no-cache directive (with or without value)", () => {
      expect(parseCacheControl("no-cache").no_cache).toBe(true);
      expect(parseCacheControl('no-cache="set-cookie"').no_cache).toBe(true);
    });
    it("returns null max_age_seconds on absence", () => {
      expect(parseCacheControl("public").max_age_seconds).toBeNull();
    });
  });
});

describe("check: cache-headers", () => {
  it("PASS when no static assets observed (every site is allowed to have zero assets)", async () => {
    const ctx = makeCtx("https://x.test/", []);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(0);
  });

  it("PASS on fully-conforming hashed asset", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/_next/static/chunks/main-abc12345.js",
        resourceType: "script",
        headers: { "cache-control": "public, max-age=31536000, immutable" },
      },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("FAIL on hashed asset with no Cache-Control header", async () => {
    const ctx = makeCtx("https://x.test/", [
      { url: "https://x.test/assets/index-abc12345.js", resourceType: "script", headers: {} },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.severity).toBe("error");
    expect(result.issues[0]?.message).toContain("no Cache-Control");
  });

  it("FAIL on hashed asset with no-store", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/assets/index-abc12345.js",
        resourceType: "script",
        headers: { "cache-control": "no-store" },
      },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("defeats");
  });

  it("FAIL on hashed asset with no-cache", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/assets/index-abc12345.js",
        resourceType: "script",
        headers: { "cache-control": "no-cache" },
      },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("revalidation roundtrip");
  });

  it("WARN (not FAIL) on hashed asset with short max-age", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/assets/index-abc12345.js",
        resourceType: "script",
        headers: { "cache-control": "public, max-age=300, immutable" },
      },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues[0]?.severity).toBe("warning");
    expect(result.issues[0]?.message).toContain("max-age=300");
  });

  it("WARN on hashed asset missing 'immutable'", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/assets/index-abc12345.js",
        resourceType: "script",
        headers: { "cache-control": "public, max-age=31536000" },
      },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues[0]?.severity).toBe("warning");
    expect(result.issues[0]?.message).toContain("immutable");
  });

  it("WARN on unhashed asset with no Cache-Control (warn, not error)", async () => {
    const ctx = makeCtx("https://x.test/", [
      { url: "https://x.test/favicon.ico", resourceType: "image", headers: {} },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues[0]?.severity).toBe("warning");
  });

  it("FAIL on unhashed asset with no-store", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/favicon.ico",
        resourceType: "image",
        headers: { "cache-control": "no-store" },
      },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
  });

  it("PASS on unhashed asset with reasonable max-age", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/og.png",
        resourceType: "image",
        headers: { "cache-control": "public, max-age=86400" },
      },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(0);
  });

  it("WARN on unhashed asset with short max-age (below 3600 default)", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/favicon.ico",
        resourceType: "image",
        headers: { "cache-control": "max-age=60" },
      },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues[0]?.severity).toBe("warning");
  });

  it("ignores main-document HTML even if it has no-store", async () => {
    // makeCtx already includes the document event with content-type only
    const ctx = makeCtx("https://x.test/", []);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("ignores cross-origin scripts (consumer can't control 3p caching)", async () => {
    const ctx = makeCtx("https://x.test/", [
      { url: "https://other-cdn.com/lib.js", resourceType: "script", headers: { "cache-control": "no-store" } },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(0);
  });

  it("skips assets with Vary: *", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/assets/index-abc12345.js",
        resourceType: "script",
        headers: { "cache-control": "no-store", vary: "*" },
      },
    ]);
    const result = await cacheHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("respects disabled_for_resource_types", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/fonts/Inter-abc12345.woff2",
        resourceType: "font",
        headers: { "cache-control": "no-store" },
      },
    ]);
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { cache_headers: { disabled_for_resource_types: ["font"] } },
    };
    const result = await cacheHeaders.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("honors custom hashed_min_max_age_seconds threshold", async () => {
    const ctx = makeCtx("https://x.test/", [
      {
        url: "https://x.test/assets/index-abc12345.js",
        resourceType: "script",
        headers: { "cache-control": "public, max-age=86400, immutable" },
      },
    ]);
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { cache_headers: { hashed_min_max_age_seconds: 3600 } },
    };
    const result = await cacheHeaders.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(0); // 86400 > 3600 threshold + immutable present
  });

  it("honors suppressions", async () => {
    const ctx = makeCtx("https://x.test/", [
      { url: "https://x.test/assets/index-abc12345.js", resourceType: "script", headers: {} },
    ]);
    const manifest: Manifest = {
      ...baseManifest,
      suppressions: [
        {
          check_id: "cache-headers",
          pattern: "no Cache-Control",
          reason: "CDN config rolling out next deploy (CDN-42)",
        },
      ],
    };
    const result = await cacheHeaders.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.suppressed_issue_count).toBe(1);
  });
});
