import { describe, expect, it } from "vitest";

import { computeDiff } from "../../src/runner/diff.js";
import type { CheckResult, Issue, Report } from "../../src/schemas.js";

// These tests pin the invariants cmdDiff depends on — that computeDiff works
// correctly against two ARBITRARY reports (not just current vs. prev from disk).
// cmdDiff is a thin composition layer over computeDiff + JSON/markdown rendering.

function mkIssue(route: string, message: string, viewport?: "desktop" | "mobile"): Issue {
  return { route, ...(viewport !== undefined ? { viewport } : {}), message, severity: "error" };
}
function mkCheck(id: string, status: CheckResult["status"], issues: Issue[]): CheckResult {
  return { id, status, issues, evidence: {}, duration_ms: 10 };
}
function mkReport(opts: { checks: CheckResult[]; started_at?: string; status?: Report["status"] }): Report {
  const status =
    opts.status ??
    (opts.checks.some((c) => c.status === "FAIL")
      ? "FAIL"
      : opts.checks.some((c) => c.status === "ERROR")
        ? "ERROR"
        : "PASS");
  return {
    version: "1",
    project_id: "test",
    env: "prod",
    started_at: opts.started_at ?? "2026-04-14T09:00:00.000Z",
    ended_at: "2026-04-14T09:00:10.000Z",
    duration_ms: 10_000,
    status,
    summary: {
      checks_run: opts.checks.length,
      checks_passed: opts.checks.filter((c) => c.status === "PASS").length,
      checks_failed: opts.checks.filter((c) => c.status === "FAIL").length,
      checks_error: 0,
      checks_skipped: 0,
      routes_checked: 1,
      viewports_checked: 1,
    },
    checks: opts.checks,
    fingerprint: "verify:test:prod:",
    artifacts_dir: "/tmp",
  };
}

describe("verify diff — arbitrary two-report comparison (cmdDiff backbone)", () => {
  it("identical reports → zero delta across the board", () => {
    const a = mkReport({ checks: [mkCheck("console-errors", "PASS", [])] });
    const b = mkReport({ checks: [mkCheck("console-errors", "PASS", [])] });
    const diff = computeDiff(b.checks, a);
    expect(diff.new).toBe(0);
    expect(diff.persisting).toBe(0);
    expect(diff.resolved).toBe(0);
    expect(diff.regressed).toBe(0);
  });

  it("A green, B red on same check → REGRESSED", () => {
    const a = mkReport({ checks: [mkCheck("canonical-host", "PASS", [])] });
    const b = mkReport({
      checks: [mkCheck("canonical-host", "FAIL", [mkIssue("/", "missing canonical", "desktop")])],
    });
    const diff = computeDiff(b.checks, a);
    expect(diff.regressed).toBe(1);
    expect(diff.new).toBe(1); // REGRESSED counts in new
    expect(diff.resolved).toBe(0);
  });

  it("A red, B green on same check → RESOLVED (synthesized onto resolved_issues)", () => {
    const a = mkReport({
      checks: [mkCheck("canonical-host", "FAIL", [mkIssue("/", "missing canonical", "desktop")])],
    });
    const b = mkReport({ checks: [mkCheck("canonical-host", "PASS", [])] });
    const diff = computeDiff(b.checks, a);
    expect(diff.resolved).toBe(1);
    expect(diff.new).toBe(0);
    expect(diff.regressed).toBe(0);
    expect(diff.resolved_issues[0]!.message).toBe("missing canonical");
    expect(diff.resolved_issues[0]!.diff_status).toBe("RESOLVED");
  });

  it("A has issue X, B has issue Y on same failing check → NEW + RESOLVED, not REGRESSED", () => {
    const a = mkReport({
      checks: [mkCheck("console-errors", "FAIL", [mkIssue("/", "error-X", "desktop")])],
    });
    const b = mkReport({
      checks: [mkCheck("console-errors", "FAIL", [mkIssue("/", "error-Y", "desktop")])],
    });
    const diff = computeDiff(b.checks, a);
    expect(diff.new).toBe(1);
    expect(diff.resolved).toBe(1);
    expect(diff.regressed).toBe(0); // check was already failing, so not REGRESSED
    expect(diff.persisting).toBe(0);
  });

  it("exit code semantics — regressed > 0 means deploy broke something", () => {
    const a = mkReport({ checks: [mkCheck("console-errors", "PASS", [])] });
    const b = mkReport({
      checks: [mkCheck("console-errors", "FAIL", [mkIssue("/", "boom", "desktop")])],
    });
    const diff = computeDiff(b.checks, a);
    // cmdDiff uses diff.regressed > 0 to exit 1
    expect(diff.regressed > 0).toBe(true);
  });
});
