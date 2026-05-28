import { describe, expect, it } from "vitest";

import { computeDiff, issueIdentity } from "../../src/runner/diff.js";
import type { CheckResult, Issue, Report } from "../../src/schemas.js";

function mkIssue(route: string, message: string, viewport?: "desktop" | "mobile"): Issue {
  return {
    route,
    ...(viewport !== undefined ? { viewport } : {}),
    message,
    severity: "error",
  };
}

function mkCheck(id: string, status: CheckResult["status"], issues: Issue[]): CheckResult {
  return { id, status, issues, evidence: {}, duration_ms: 10 };
}

function mkPrevReport(checks: CheckResult[]): Report {
  return {
    version: "1",
    project_id: "test",
    env: "prod",
    started_at: "2026-04-13T09:00:00.000Z",
    ended_at: "2026-04-13T09:00:10.000Z",
    duration_ms: 10_000,
    status: "FAIL",
    summary: {
      checks_run: checks.length,
      checks_passed: checks.filter((c) => c.status === "PASS").length,
      checks_failed: checks.filter((c) => c.status === "FAIL").length,
      checks_error: 0,
      checks_skipped: 0,
      routes_checked: 1,
      viewports_checked: 1,
    },
    checks,
    fingerprint: "verify:test:prod:",
    artifacts_dir: "/tmp",
  };
}

describe("issueIdentity", () => {
  it("is stable across calls for identical inputs", () => {
    const i: Issue = mkIssue("/", "boom", "desktop");
    expect(issueIdentity("console-errors", i)).toBe(issueIdentity("console-errors", i));
  });

  it("differentiates by check id", () => {
    const i: Issue = mkIssue("/", "boom", "desktop");
    expect(issueIdentity("a", i)).not.toBe(issueIdentity("b", i));
  });

  it("differentiates by route", () => {
    expect(issueIdentity("c", mkIssue("/a", "x"))).not.toBe(issueIdentity("c", mkIssue("/b", "x")));
  });

  it("differentiates by viewport (treats missing as 'any')", () => {
    expect(issueIdentity("c", mkIssue("/", "x", "desktop"))).not.toBe(issueIdentity("c", mkIssue("/", "x", "mobile")));
    expect(issueIdentity("c", mkIssue("/", "x"))).not.toBe(issueIdentity("c", mkIssue("/", "x", "desktop")));
  });
});

describe("computeDiff", () => {
  it("returns neutral summary on first run (no prev report)", () => {
    const cur = [mkCheck("console-errors", "FAIL", [mkIssue("/", "err1", "desktop")])];
    const d = computeDiff(cur, null);
    expect(d).toEqual({
      against_run: null,
      new: 0,
      persisting: 0,
      resolved: 0,
      regressed: 0,
      resolved_issues: [],
    });
  });

  it("tags PERSISTING when the same issue appears in both runs", () => {
    const issue = mkIssue("/", "err1", "desktop");
    const prev = mkPrevReport([mkCheck("console-errors", "FAIL", [issue])]);
    const cur = [mkCheck("console-errors", "FAIL", [{ ...issue }])];
    const d = computeDiff(cur, prev);
    expect(d.persisting).toBe(1);
    expect(d.new).toBe(0);
    expect(d.regressed).toBe(0);
    expect(d.resolved).toBe(0);
    expect(cur[0]!.issues[0]!.diff_status).toBe("PERSISTING");
  });

  it("tags NEW when issue is new but check was already failing", () => {
    const prev = mkPrevReport([mkCheck("console-errors", "FAIL", [mkIssue("/", "old-err", "desktop")])]);
    const cur = [mkCheck("console-errors", "FAIL", [mkIssue("/", "new-err", "desktop")])];
    const d = computeDiff(cur, prev);
    expect(d.new).toBe(1);
    expect(d.regressed).toBe(0);
    expect(d.resolved).toBe(1);
    expect(cur[0]!.issues[0]!.diff_status).toBe("NEW");
    expect(d.resolved_issues[0]!.message).toBe("old-err");
    expect(d.resolved_issues[0]!.diff_status).toBe("RESOLVED");
  });

  it("tags REGRESSED when check was PASS and now has a failing issue", () => {
    const prev = mkPrevReport([mkCheck("canonical-host", "PASS", [])]);
    const cur = [mkCheck("canonical-host", "FAIL", [mkIssue("/", "missing canonical", "desktop")])];
    const d = computeDiff(cur, prev);
    expect(d.regressed).toBe(1);
    expect(d.new).toBe(1); // REGRESSED counts toward new
    expect(d.persisting).toBe(0);
    expect(cur[0]!.issues[0]!.diff_status).toBe("REGRESSED");
  });

  it("RESOLVED issues are synthesized from prev report onto resolved_issues", () => {
    const prev = mkPrevReport([
      mkCheck("console-errors", "FAIL", [mkIssue("/about", "err1", "desktop"), mkIssue("/about", "err2", "desktop")]),
    ]);
    const cur = [mkCheck("console-errors", "PASS", [])];
    const d = computeDiff(cur, prev);
    expect(d.resolved).toBe(2);
    expect(d.new).toBe(0);
    expect(d.resolved_issues).toHaveLength(2);
    expect(d.resolved_issues.every((i) => i.diff_status === "RESOLVED")).toBe(true);
  });

  it("mixed: some PERSISTING, some NEW, some RESOLVED on the same check", () => {
    const prev = mkPrevReport([
      mkCheck("console-errors", "FAIL", [
        mkIssue("/", "stayed", "desktop"),
        mkIssue("/", "gone", "desktop"),
      ]),
    ]);
    const cur = [
      mkCheck("console-errors", "FAIL", [
        mkIssue("/", "stayed", "desktop"),
        mkIssue("/", "appeared", "desktop"),
      ]),
    ];
    const d = computeDiff(cur, prev);
    expect(d.persisting).toBe(1);
    expect(d.new).toBe(1);
    expect(d.resolved).toBe(1);
    expect(d.regressed).toBe(0);
    const stayed = cur[0]!.issues.find((i) => i.message === "stayed");
    const appeared = cur[0]!.issues.find((i) => i.message === "appeared");
    expect(stayed?.diff_status).toBe("PERSISTING");
    expect(appeared?.diff_status).toBe("NEW");
  });
});
