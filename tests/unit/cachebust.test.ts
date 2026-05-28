import { describe, expect, it } from "vitest";

import { applyCachebust } from "../../src/runner/orchestrator.js";

const RUN_ID = "2026-04-13T10-00-00-000Z";

describe("applyCachebust", () => {
  it("no-op when disabled", () => {
    expect(applyCachebust("https://example.com/", false, RUN_ID)).toBe("https://example.com/");
  });

  it("appends ?_verify=<runId> to clean URL", () => {
    expect(applyCachebust("https://example.com/services", true, RUN_ID)).toBe(
      `https://example.com/services?_verify=${encodeURIComponent(RUN_ID)}`,
    );
  });

  it("appends with & when URL already has query string", () => {
    expect(applyCachebust("https://example.com/?utm=x", true, RUN_ID)).toBe(
      `https://example.com/?utm=x&_verify=${encodeURIComponent(RUN_ID)}`,
    );
  });

  it("preserves fragment after appending query param", () => {
    expect(applyCachebust("https://example.com/docs#section-2", true, RUN_ID)).toBe(
      `https://example.com/docs?_verify=${encodeURIComponent(RUN_ID)}#section-2`,
    );
  });

  it("preserves fragment when URL already has query + fragment", () => {
    expect(applyCachebust("https://example.com/?a=1#top", true, RUN_ID)).toBe(
      `https://example.com/?a=1&_verify=${encodeURIComponent(RUN_ID)}#top`,
    );
  });

  it("url-encodes runId (has colons + dots)", () => {
    const got = applyCachebust("https://example.com/", true, "2026-04-13T10:00:00.123Z");
    expect(got).toContain("_verify=2026-04-13T10%3A00%3A00.123Z");
  });
});
