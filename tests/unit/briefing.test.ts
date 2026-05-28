import { describe, expect, it } from "vitest";

import { extractFindings, renderBriefing } from "../../src/briefing/generate.js";
import type { Report } from "../../src/schemas.js";

function mkReport(overrides: Partial<Report> = {}): Report {
  return {
    version: "1",
    project_id: "test",
    env: "prod",
    started_at: "2026-04-13T09:00:00.000Z",
    ended_at: "2026-04-13T09:00:30.000Z",
    duration_ms: 30_000,
    status: "FAIL",
    summary: {
      checks_run: 18,
      checks_passed: 14,
      checks_failed: 1,
      checks_error: 0,
      checks_skipped: 3,
      routes_checked: 3,
      viewports_checked: 2,
      failed_by_tier: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
    },
    checks: [
      {
        id: "canonical-host",
        status: "FAIL",
        tier: "P0",
        issues: [
          {
            route: "/",
            viewport: "desktop",
            message: "link[rel=canonical] missing",
            severity: "error",
            diff_status: "REGRESSED",
          },
        ],
        evidence: { screenshot: "screenshots/root-desktop.png" },
        duration_ms: 12,
      },
    ],
    fingerprint: "verify:test:prod:canonical-host",
    artifacts_dir: "/tmp/runs/test/2026-04-13",
    diff: {
      against_run: "2026-04-13T08:00:00.000Z",
      new: 1,
      persisting: 0,
      resolved: 2,
      regressed: 1,
      resolved_issues: [
        { route: "/about", viewport: "desktop", message: "old issue", severity: "error", diff_status: "RESOLVED" },
        { route: "/about", viewport: "mobile", message: "old issue", severity: "error", diff_status: "RESOLVED" },
      ],
    },
    ...overrides,
  };
}

describe("extractFindings", () => {
  it("returns one finding per FAILed check with at least one issue", () => {
    const findings = extractFindings(mkReport(), "2026-04-13T10:00:00Z");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.check_id).toBe("canonical-host");
    expect(findings[0]!.tier).toBe("P0");
    expect(findings[0]!.diff_status).toBe("REGRESSED");
  });

  it("excludes PASS / SKIP / ERROR checks", () => {
    const r = mkReport({
      checks: [
        { id: "console-errors", status: "PASS", issues: [], evidence: {}, duration_ms: 5 },
        { id: "ga4-firing", status: "SKIP", issues: [], evidence: {}, duration_ms: 1 },
        { id: "broken", status: "ERROR", issues: [], evidence: {}, duration_ms: 30 },
      ],
    });
    expect(extractFindings(r, "now")).toHaveLength(0);
  });

  it("collapses multi-route check into one finding with merged route/viewport lists", () => {
    const r = mkReport({
      checks: [
        {
          id: "seo-meta",
          status: "FAIL",
          tier: "P2",
          issues: [
            { route: "/", viewport: "desktop", message: "missing canonical", severity: "error" },
            { route: "/about", viewport: "desktop", message: "missing canonical", severity: "error" },
            { route: "/about", viewport: "mobile", message: "missing canonical", severity: "error" },
          ],
          evidence: {},
          duration_ms: 20,
        },
      ],
    });
    const findings = extractFindings(r, "now");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.affected_routes).toEqual(["/", "/about"]);
    expect(findings[0]!.affected_viewports).toEqual(["desktop", "mobile"]);
    expect(findings[0]!.issue_count).toBe(3);
  });

  it("stamps verified_at on each finding", () => {
    const findings = extractFindings(mkReport(), "2026-04-13T10:00:00Z");
    expect(findings[0]!.verified_at).toBe("2026-04-13T10:00:00Z");
  });
});

describe("renderBriefing — markdown", () => {
  it("renders a clean PASS report with 'No findings'", () => {
    const r = mkReport({
      status: "PASS",
      checks: [{ id: "console-errors", status: "PASS", issues: [], evidence: {}, duration_ms: 5 }],
      summary: {
        ...mkReport().summary,
        checks_failed: 0,
        failed_by_tier: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
      },
    });
    const md = renderBriefing(r);
    expect(md).toContain("**Status:** ✓ **PASS**");
    expect(md).toContain("## No findings");
  });

  it("highlights REGRESSED findings prominently", () => {
    const md = renderBriefing(mkReport());
    expect(md).toContain("🚨 **REGRESSED**");
    expect(md).toContain("**REGRESSED: 1**");
  });

  it("includes RESOLVED issues section when present", () => {
    const md = renderBriefing(mkReport());
    expect(md).toContain("## Resolved since last run — 2");
    expect(md).toContain("✅");
  });

  it("groups findings by tier with most-severe-first headings", () => {
    const r = mkReport({
      checks: [
        {
          id: "broken-links",
          status: "FAIL",
          tier: "P3",
          issues: [{ route: "/", message: "broken: 404 /old", severity: "error" }],
          evidence: {},
          duration_ms: 1,
        },
        {
          id: "auth-flow",
          status: "FAIL",
          tier: "P0",
          issues: [{ route: "/dashboard", message: "auth flow failed", severity: "error" }],
          evidence: {},
          duration_ms: 1,
        },
      ],
    });
    const md = renderBriefing(r);
    const p0Idx = md.indexOf("P0 — Revenue blocker");
    const p3Idx = md.indexOf("P3 — Hygiene");
    expect(p0Idx).toBeGreaterThan(0);
    expect(p3Idx).toBeGreaterThan(p0Idx);
  });

  it("uses framework-specific fix template when resolver returns one", () => {
    const md = renderBriefing(mkReport(), {
      stack: "next-app-router-15",
      fixTemplateResolver: (id, stack) => (id === "canonical-host" && stack === "next-app-router-15" ? "FIX_TEMPLATE_BODY_HERE" : null),
    });
    expect(md).toContain("FIX_TEMPLATE_BODY_HERE");
    expect(md).toContain("**Fix (next-app-router-15):**");
  });
});

describe("renderBriefing — agent-prompt", () => {
  it("emits terse structured prompt suitable for direct agent paste", () => {
    const out = renderBriefing(mkReport(), { format: "agent-prompt" });
    expect(out).toMatch(/^verify run for test\/prod/);
    expect(out).toContain("findings=1");
    expect(out).toContain("[REGRESSED]");
    expect(out).toContain("tier: P0");
    expect(out).toContain("verified_at: 2026-04-13T09:00:30.000Z");
  });

  it("emits clean message when no findings", () => {
    const r = mkReport({
      status: "PASS",
      checks: [{ id: "console-errors", status: "PASS", issues: [], evidence: {}, duration_ms: 5 }],
    });
    const out = renderBriefing(r, { format: "agent-prompt" });
    expect(out).toContain("findings=0");
  });
});

describe("renderBriefing — reverify (F2)", () => {
  it("resolved-by-recheck findings move out of active section and into resolved-by-recheck", () => {
    const r = mkReport();
    const md = renderBriefing(r, {
      reverified: { "canonical-host": { verifiedAt: "2026-04-14T10:00:00Z", resolved: true } },
    });
    expect(md).toContain("✅ Resolved by recheck");
    expect(md).toContain("2026-04-14T10:00:00Z");
    // Findings section should show 'No findings' because the only one was resolved
    expect(md).toContain("## No findings");
  });

  it("still-failing findings get the fresh verified_at stamp", () => {
    const r = mkReport();
    const md = renderBriefing(r, {
      reverified: { "canonical-host": { verifiedAt: "2026-04-14T10:00:00Z", resolved: false } },
    });
    expect(md).toContain("2026-04-14T10:00:00Z");
    // Active findings section still present
    expect(md).toContain("🚨 **REGRESSED**");
  });

  it("agent-prompt format surfaces resolved_by_recheck count", () => {
    const r = mkReport();
    const out = renderBriefing(r, {
      format: "agent-prompt",
      reverified: { "canonical-host": { verifiedAt: "2026-04-14T10:00:00Z", resolved: true } },
    });
    expect(out).toContain("resolved_by_recheck=1");
    expect(out).toContain("findings=0");
  });

  it("no reverified map → baseline behavior unchanged (regression safety)", () => {
    const md = renderBriefing(mkReport());
    expect(md).toContain("🚨 **REGRESSED**");
    expect(md).not.toContain("Resolved by recheck");
  });
});

describe("renderBriefing — trace URL surfacing (T4)", () => {
  it("renders Replay block with `playwright show-trace` command when trace evidence exists", () => {
    const r = mkReport();
    r.checks[0]!.evidence.trace = "/tmp/runs/test/2026-04-14/traces/root-desktop.zip";
    const md = renderBriefing(r);
    expect(md).toContain("**Replay:**");
    expect(md).toContain("npx playwright show-trace /tmp/runs/test/2026-04-14/traces/root-desktop.zip");
    expect(md).toContain("hosted viewer");
  });

  it("does NOT render Replay block when no trace evidence present", () => {
    const r = mkReport();
    delete (r.checks[0]!.evidence as Record<string, string>).trace;
    const md = renderBriefing(r);
    expect(md).not.toContain("**Replay:**");
  });
});

describe("renderBriefing — html", () => {
  it("emits valid-ish html with a findings table", () => {
    const html = renderBriefing(mkReport(), { format: "html" });
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<table");
    expect(html).toContain("canonical-host");
  });

  it("escapes html special chars in finding ids/titles", () => {
    const r = mkReport({
      checks: [
        {
          id: "x",
          status: "FAIL",
          tier: "P2",
          issues: [{ route: "/<script>", message: "<dangerous>", severity: "error" }],
          evidence: {},
          duration_ms: 1,
        },
      ],
    });
    const html = renderBriefing(r, { format: "html" });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;");
  });
});
