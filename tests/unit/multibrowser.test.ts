import { describe, expect, it } from "vitest";

import { ManifestSchema, ReportSchema } from "../../src/schemas.js";

describe("multi-browser schema surface", () => {
  it("accepts browsers field with chromium/firefox/webkit", () => {
    const result = ManifestSchema.safeParse({
      version: "1",
      project_id: "test",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      browsers: ["chromium", "webkit"],
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.browsers).toEqual(["chromium", "webkit"]);
  });

  it("rejects unknown browser engines (safari/edge not supported)", () => {
    const result = ManifestSchema.safeParse({
      version: "1",
      project_id: "test",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      browsers: ["safari"],
    });
    expect(result.success).toBe(false);
  });

  it("browsers is optional — manifests without it parse unchanged", () => {
    const result = ManifestSchema.safeParse({
      version: "1",
      project_id: "test",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.browsers).toBeUndefined();
  });

  it("Issue.browser is optional and accepts chromium/firefox/webkit", () => {
    const tsCompatReport = {
      version: "1",
      project_id: "test",
      env: "prod",
      started_at: "2026-04-15T00:00:00.000Z",
      ended_at: "2026-04-15T00:00:10.000Z",
      duration_ms: 10_000,
      status: "FAIL",
      summary: {
        checks_run: 1,
        checks_passed: 0,
        checks_failed: 1,
        checks_error: 0,
        checks_skipped: 0,
        routes_checked: 1,
        viewports_checked: 1,
        browsers_checked: 2,
      },
      checks: [
        {
          id: "console-errors",
          status: "FAIL",
          issues: [
            { route: "/", viewport: "desktop", browser: "webkit", message: "x", severity: "error" },
          ],
          evidence: {},
          duration_ms: 0,
        },
      ],
      fingerprint: "verify:test:prod:console-errors",
      artifacts_dir: "/tmp",
    };
    const result = ReportSchema.safeParse(tsCompatReport);
    expect(result.success).toBe(true);
  });

  it("Issue.browser absent stays back-compat", () => {
    const tsCompatReport = {
      version: "1",
      project_id: "test",
      env: "prod",
      started_at: "2026-04-15T00:00:00.000Z",
      ended_at: "2026-04-15T00:00:10.000Z",
      duration_ms: 10_000,
      status: "PASS",
      summary: {
        checks_run: 1,
        checks_passed: 1,
        checks_failed: 0,
        checks_error: 0,
        checks_skipped: 0,
        routes_checked: 1,
        viewports_checked: 1,
      },
      checks: [
        { id: "console-errors", status: "PASS", issues: [], evidence: {}, duration_ms: 0 },
      ],
      fingerprint: "verify:test:prod:",
      artifacts_dir: "/tmp",
    };
    const result = ReportSchema.safeParse(tsCompatReport);
    expect(result.success).toBe(true);
    // browsers_checked absent in single-browser reports
    if (result.success) expect(result.data.summary.browsers_checked).toBeUndefined();
  });
});
