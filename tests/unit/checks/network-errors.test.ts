import type { Request, Response } from "playwright";
import { describe, expect, it } from "vitest";

import { networkErrors } from "../../../src/checks/network-errors.js";
import type { CheckContext, NetworkEvent } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

function mkRequest(url: string, method = "GET", rt: string = "xhr"): Request {
  return {
    url: () => url,
    method: () => method,
    resourceType: () => rt,
  } as unknown as Request;
}

function mkResponse(status: number): Response {
  return { status: () => status } as unknown as Response;
}

function mkEv(url: string, status: number | null, opts?: { failed?: boolean; rt?: string }): NetworkEvent {
  return {
    request: mkRequest(url, "GET", opts?.rt ?? "xhr"),
    response: status === null ? null : mkResponse(status),
    failed: opts?.failed ?? false,
  };
}

function makeCtx(events: NetworkEvent[], pageUrl = "https://nicaudconstructionllc.com/"): CheckContext {
  return {
    page: { url: () => pageUrl } as CheckContext["page"],
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: events,
    logger: silentLogger,
    evidenceDir: "/tmp/verify-test",
    now: () => new Date("2026-04-12T22:00:00Z"),
  };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "nc",
  envs: { prod: { base_url: "https://nicaudconstructionllc.com" } },
  routes: ["/"],
  viewports: ["desktop"],
};

describe("check: network-errors", () => {
  it("PASSes on clean network traffic", async () => {
    const ctx = makeCtx([
      mkEv("https://nicaudconstructionllc.com/", 200),
      mkEv("https://nicaudconstructionllc.com/app.js", 200),
    ]);
    const result = await networkErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("FAILs on a 500 response for a same-origin resource", async () => {
    const ctx = makeCtx([
      mkEv("https://nicaudconstructionllc.com/api/status", 500),
    ]);
    const result = await networkErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("500");
  });

  it("ignores 4xx/5xx from cross-origin resources (not our fault)", async () => {
    const ctx = makeCtx([mkEv("https://cdn.third-party.com/font.woff", 404)]);
    const result = await networkErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("FAILs on a requestfailed event", async () => {
    const ctx = makeCtx([mkEv("https://nicaudconstructionllc.com/blocked.js", null, { failed: true })]);
    const result = await networkErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("failed");
  });

  it("honors suppressions", async () => {
    const ctx = makeCtx([mkEv("https://nicaudconstructionllc.com/ping", 503)]);
    const manifest: Manifest = {
      ...baseManifest,
      suppressions: [
        {
          check_id: "network-errors",
          pattern: "/ping",
          reason: "known flaky keepalive endpoint, tracked in NC-44",
        },
      ],
    };
    const result = await networkErrors.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.suppressed_issue_count).toBe(1);
  });
});
