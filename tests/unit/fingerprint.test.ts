import { describe, expect, it } from "vitest";

import { computeFingerprint } from "../../src/runner/fingerprint.js";
import type { CheckResult } from "../../src/schemas.js";

function mk(id: string, status: CheckResult["status"]): CheckResult {
  return { id, status, issues: [], evidence: {}, duration_ms: 0 };
}

describe("computeFingerprint", () => {
  it("returns the empty-failure-set form on all-PASS", () => {
    const fp = computeFingerprint({
      project_id: "nc", env: "prod",
      checks: [mk("console-errors", "PASS"), mk("ga4-firing", "PASS")],
    });
    expect(fp).toBe("verify:nc:prod:");
  });

  it("includes only FAILed check ids, sorted", () => {
    const fp = computeFingerprint({
      project_id: "nc", env: "prod",
      checks: [mk("ga4-firing", "FAIL"), mk("console-errors", "FAIL"), mk("seo-meta", "PASS")],
    });
    expect(fp).toBe("verify:nc:prod:console-errors,ga4-firing");
  });

  it("is deterministic across re-runs with same failure set (dedupe property)", () => {
    const a = computeFingerprint({
      project_id: "nc", env: "prod",
      checks: [mk("console-errors", "FAIL"), mk("ga4-firing", "FAIL")],
    });
    const b = computeFingerprint({
      project_id: "nc", env: "prod",
      checks: [mk("ga4-firing", "FAIL"), mk("console-errors", "FAIL")],
    });
    expect(a).toBe(b);
  });

  it("differentiates by env", () => {
    const prod = computeFingerprint({ project_id: "nc", env: "prod", checks: [mk("console-errors", "FAIL")] });
    const stag = computeFingerprint({ project_id: "nc", env: "staging", checks: [mk("console-errors", "FAIL")] });
    expect(prod).not.toBe(stag);
  });

  it("differentiates by project", () => {
    const nc = computeFingerprint({ project_id: "site-a", env: "prod", checks: [mk("console-errors", "FAIL")] });
    const el = computeFingerprint({ project_id: "site-b", env: "prod", checks: [mk("console-errors", "FAIL")] });
    expect(nc).not.toBe(el);
  });

  it("ERROR and SKIP do not appear in the failure set (only FAIL does)", () => {
    const fp = computeFingerprint({
      project_id: "nc", env: "prod",
      checks: [mk("console-errors", "ERROR"), mk("ga4-firing", "SKIP"), mk("seo-meta", "FAIL")],
    });
    expect(fp).toBe("verify:nc:prod:seo-meta");
  });
});
