import type { Page, Request, Response } from "playwright";
import { describe, expect, it } from "vitest";

import { securityHeaders } from "../../../src/checks/security-headers.js";
import type { CheckContext, NetworkEvent } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

function mkResponseWithHeaders(headers: Record<string, string>): Response {
  return {
    async allHeaders() {
      return headers;
    },
  } as unknown as Response;
}

function mkNetworkEventForMainDoc(url: string, headers: Record<string, string>): NetworkEvent {
  const req = { url: () => url } as unknown as Request;
  return { request: req, response: mkResponseWithHeaders(headers), failed: false };
}

function makeCtx(url: string, headers: Record<string, string>): CheckContext {
  return {
    page: { url: () => url } as Page,
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: [mkNetworkEventForMainDoc(url, headers)],
    logger: silentLogger,
    evidenceDir: "/tmp",
    now: () => new Date("2026-04-14T10:00:00Z"),
  };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "test",
  envs: { prod: { base_url: "https://x.test" } },
  routes: ["/"],
  viewports: ["desktop"],
};

const goodHeaders = {
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "content-security-policy": "default-src 'self'",
};

describe("check: security-headers", () => {
  it("PASS on a fully-configured site", async () => {
    const ctx = makeCtx("https://x.test/", goodHeaders);
    const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(0);
  });

  it("FAIL when HSTS is missing", async () => {
    const headers = { ...goodHeaders };
    delete (headers as Record<string, string>)["strict-transport-security"];
    const ctx = makeCtx("https://x.test/", headers);
    const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("strict-transport-security");
    expect(result.issues[0]?.message).toContain("downgrade to HTTP");
  });

  it("warning (not FAIL) when HSTS max-age too short", async () => {
    const headers = { ...goodHeaders, "strict-transport-security": "max-age=3600" };
    const ctx = makeCtx("https://x.test/", headers);
    const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues[0]?.severity).toBe("warning");
    expect(result.issues[0]?.message).toContain("preload submission");
  });

  it("FAIL on X-Powered-By (default forbidden)", async () => {
    const headers = { ...goodHeaders, "x-powered-by": "Express 5.0" };
    const ctx = makeCtx("https://x.test/", headers);
    const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("x-powered-by");
    expect(result.issues[0]?.message).toContain("Express 5.0");
  });

  it("CSP advisory by default — missing CSP is warning, not FAIL", async () => {
    const headers = { ...goodHeaders };
    delete (headers as Record<string, string>)["content-security-policy"];
    const ctx = makeCtx("https://x.test/", headers);
    const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues[0]?.severity).toBe("warning");
  });

  it("CSP strict — missing CSP is FAIL", async () => {
    const headers = { ...goodHeaders };
    delete (headers as Record<string, string>)["content-security-policy"];
    const ctx = makeCtx("https://x.test/", headers);
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { security_headers: { csp_mode: "strict" } },
    };
    const result = await securityHeaders.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.severity).toBe("error");
  });

  it("SKIP when main-document response not captured (about:blank case)", async () => {
    const ctx: CheckContext = {
      page: { url: () => "about:blank" } as Page,
      consoleMessages: [],
      consoleEvents: [],
      firstInteractionAt: null,
      markInteraction: () => {},
      networkEvents: [],
      logger: silentLogger,
      evidenceDir: "/tmp",
      now: () => new Date(),
    };
    const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("honors custom required list from manifest", async () => {
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        security_headers: { required: ["cross-origin-opener-policy"] },
      },
    };
    const ctx = makeCtx("https://x.test/", goodHeaders); // has good headers but not COOP
    const result = await securityHeaders.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("cross-origin-opener-policy");
  });

  it("honors suppressions", async () => {
    const headers = { ...goodHeaders };
    delete (headers as Record<string, string>)["strict-transport-security"];
    const ctx = makeCtx("https://x.test/", headers);
    const manifest: Manifest = {
      ...baseManifest,
      suppressions: [
        {
          check_id: "security-headers",
          pattern: "strict-transport-security",
          reason: "HSTS ships in next CDN rotation (INFRA-91)",
        },
      ],
    };
    const result = await securityHeaders.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.suppressed_issue_count).toBe(1);
  });

  describe("v0.11.3 — version-bearing detection on Server / X-Powered-By", () => {
    it("FAIL on Server: nginx/1.18.0 (version-bearing)", async () => {
      const headers = { ...goodHeaders, server: "nginx/1.18.0" };
      const ctx = makeCtx("https://x.test/", headers);
      const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
      expect(result.status).toBe("FAIL");
      const issue = result.issues.find((i) => i.message.includes("'server'"));
      expect(issue?.severity).toBe("error");
      expect(issue?.message).toContain("CVE-mappable");
      expect(issue?.message).toContain("nginx/1.18.0");
    });

    it("FAIL on Server: Apache/2.4.54 (Ubuntu) mod_perl/2.0.11 (version-bearing)", async () => {
      const headers = { ...goodHeaders, server: "Apache/2.4.54 (Ubuntu) mod_perl/2.0.11 OpenSSL/3.0.7" };
      const ctx = makeCtx("https://x.test/", headers);
      const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
      expect(result.status).toBe("FAIL");
      const issue = result.issues.find((i) => i.message.includes("'server'"));
      expect(issue?.severity).toBe("error");
    });

    it("FAIL on Server: Microsoft-IIS/10.0 (version-bearing)", async () => {
      const headers = { ...goodHeaders, server: "Microsoft-IIS/10.0" };
      const ctx = makeCtx("https://x.test/", headers);
      const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
      expect(result.status).toBe("FAIL");
      const issue = result.issues.find((i) => i.message.includes("'server'"));
      expect(issue?.severity).toBe("error");
    });

    it("PASS on Server: CloudFront (bare vendor identifier — warning only)", async () => {
      const headers = { ...goodHeaders, server: "CloudFront" };
      const ctx = makeCtx("https://x.test/", headers);
      const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      const issue = result.issues.find((i) => i.message.includes("'server'"));
      expect(issue?.severity).toBe("warning");
      expect(issue?.message).toContain("bare vendor identifier");
      expect(issue?.message).toContain("informational only");
    });

    it("PASS on Server: cloudflare (bare vendor identifier — warning only)", async () => {
      const headers = { ...goodHeaders, server: "cloudflare" };
      const ctx = makeCtx("https://x.test/", headers);
      const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      const issue = result.issues.find((i) => i.message.includes("'server'"));
      expect(issue?.severity).toBe("warning");
    });

    it("PASS on Server: AmazonS3 (bare vendor identifier — warning only)", async () => {
      const headers = { ...goodHeaders, server: "AmazonS3" };
      const ctx = makeCtx("https://x.test/", headers);
      const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      const issue = result.issues.find((i) => i.message.includes("'server'"));
      expect(issue?.severity).toBe("warning");
    });

    it("PASS on Server: Kestrel (bare vendor identifier — warning only)", async () => {
      const headers = { ...goodHeaders, server: "Kestrel" };
      const ctx = makeCtx("https://x.test/", headers);
      const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      const issue = result.issues.find((i) => i.message.includes("'server'"));
      expect(issue?.severity).toBe("warning");
    });

    it("PASS on empty Server header (no value, no leak — warning only)", async () => {
      const headers = { ...goodHeaders, server: "" };
      const ctx = makeCtx("https://x.test/", headers);
      const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      const issue = result.issues.find((i) => i.message.includes("'server'"));
      expect(issue?.severity).toBe("warning");
    });

    it("FAIL on X-Powered-By: PHP/8.1.2 (version-bearing)", async () => {
      const headers = { ...goodHeaders, "x-powered-by": "PHP/8.1.2" };
      const ctx = makeCtx("https://x.test/", headers);
      const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
      expect(result.status).toBe("FAIL");
      const issue = result.issues.find((i) => i.message.includes("'x-powered-by'"));
      expect(issue?.severity).toBe("error");
      expect(issue?.message).toContain("CVE-mappable");
    });

    it("PASS on X-Powered-By: Express (no version — warning only)", async () => {
      const headers = { ...goodHeaders, "x-powered-by": "Express" };
      const ctx = makeCtx("https://x.test/", headers);
      const result = await securityHeaders.run(ctx, baseManifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      const issue = result.issues.find((i) => i.message.includes("'x-powered-by'"));
      expect(issue?.severity).toBe("warning");
      expect(issue?.message).toContain("bare vendor identifier");
    });

    it("FAIL on consumer-added forbidden header (presence = error, version-bearing rule does NOT apply)", async () => {
      const headers = { ...goodHeaders, "x-foo": "whatever" };
      const ctx = makeCtx("https://x.test/", headers);
      const manifest: Manifest = {
        ...baseManifest,
        expectations: { security_headers: { forbidden: ["x-foo"] } },
      };
      const result = await securityHeaders.run(ctx, manifest, "/", "desktop");
      expect(result.status).toBe("FAIL");
      const issue = result.issues.find((i) => i.message.includes("'x-foo'"));
      expect(issue?.severity).toBe("error");
      expect(issue?.message).toContain("CVE-mappable");
    });
  });
});
