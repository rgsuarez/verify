import type { Request } from "playwright";
import { describe, expect, it } from "vitest";

import { networkErrors } from "../../../src/checks/network-errors.js";
import type { CheckContext, NetworkEvent } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

function mkRequest(url: string, resourceType: string, failureText?: string): Request {
  return {
    url: () => url,
    method: () => "GET",
    resourceType: () => resourceType,
    failure: () => (failureText !== undefined ? { errorText: failureText } : null),
  } as unknown as Request;
}

function makeCtx(events: NetworkEvent[]): CheckContext {
  return {
    page: { url: () => "https://example.com/" } as CheckContext["page"],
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
  project_id: "example",
  envs: { prod: { base_url: "https://example.com" } },
  routes: ["/"],
  viewports: ["desktop"],
};

describe("check: network-errors — media ERR_ABORTED filter", () => {
  it("does NOT flag ERR_ABORTED on a <video> request (benign)", async () => {
    const ctx = makeCtx([
      {
        request: mkRequest("https://example.com/videos/hero.mp4", "media", "net::ERR_ABORTED"),
        response: null,
        failed: true,
      },
    ]);
    const result = await networkErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("does NOT flag ERR_ABORTED on <audio> either", async () => {
    const ctx = makeCtx([
      {
        request: mkRequest("https://example.com/audio/notification.ogg", "media", "net::ERR_ABORTED"),
        response: null,
        failed: true,
      },
    ]);
    const result = await networkErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("DOES still flag a real failure (non-ABORTED) on media", async () => {
    const ctx = makeCtx([
      {
        request: mkRequest("https://example.com/videos/hero.mp4", "media", "net::ERR_NAME_NOT_RESOLVED"),
        response: null,
        failed: true,
      },
    ]);
    const result = await networkErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
  });

  it("DOES flag ERR_ABORTED on non-media (e.g., xhr, document)", async () => {
    const ctx = makeCtx([
      {
        request: mkRequest("https://example.com/api/submit", "xhr", "net::ERR_ABORTED"),
        response: null,
        failed: true,
      },
    ]);
    const result = await networkErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
  });
});
