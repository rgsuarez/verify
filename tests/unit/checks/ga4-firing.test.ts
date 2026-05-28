import type { Request } from "playwright";
import { describe, expect, it } from "vitest";

import { ga4Firing } from "../../../src/checks/ga4-firing.js";
import type { CheckContext, NetworkEvent } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

function mkRequest(url: string): Request {
  return {
    url: () => url,
    method: () => "GET",
    resourceType: () => "xhr",
  } as unknown as Request;
}

function mkNetwork(urls: string[]): NetworkEvent[] {
  return urls.map((u) => ({ request: mkRequest(u), response: null, failed: false }));
}

function makeCtx(urls: string[]): CheckContext {
  return {
    page: { url: () => "https://nicaudconstructionllc.com/" } as CheckContext["page"],
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: mkNetwork(urls),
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
  expectations: { ga4_ids: ["G-03JBZ7FVXS"] },
};

describe("check: ga4-firing", () => {
  it("SKIPs when no GA4 IDs are expected", async () => {
    const ctx = makeCtx([]);
    const result = await ga4Firing.run(ctx, { ...baseManifest, expectations: {} }, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("PASSes when the expected tag fires via gtag/js", async () => {
    const ctx = makeCtx(["https://www.googletagmanager.com/gtag/js?id=G-03JBZ7FVXS"]);
    const result = await ga4Firing.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect((result.details as Record<string, unknown>)["detected"]).toEqual(["G-03JBZ7FVXS"]);
  });

  it("PASSes when the expected tag fires via /collect with tid param", async () => {
    const ctx = makeCtx([
      "https://www.google-analytics.com/g/collect?v=2&tid=G-03JBZ7FVXS&en=page_view",
    ]);
    const result = await ga4Firing.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("FAILs when the expected tag does not fire", async () => {
    const ctx = makeCtx(["https://cdn.example.com/app.js"]);
    const result = await ga4Firing.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("G-03JBZ7FVXS");
  });

  it("FAILs when wrong GA4 id fires (catches copy-paste-from-other-client bugs)", async () => {
    const ctx = makeCtx(["https://www.googletagmanager.com/gtag/js?id=G-999WRONG"]);
    const result = await ga4Firing.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    const details = result.details as Record<string, unknown>;
    expect(details["detected"]).toContain("G-999WRONG");
    expect(details["detected"]).not.toContain("G-03JBZ7FVXS");
  });
});
