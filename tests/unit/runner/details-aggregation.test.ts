import { describe, expect, it } from "vitest";

import { mergeCheckResult } from "../../../src/runner/orchestrator.js";
import type { CheckResult } from "../../../src/schemas.js";

/**
 * Pins the consistency contract between `result.issues` and `result.details`
 * across multi-route × multi-viewport invocations.
 *
 * Pre-fix, `mergeCheckResult` accumulated `issues` across every (route,
 * viewport) invocation but kept `details` as first-write-wins for every
 * field except the explicit `errors[]` array. For the accessibility check
 * — which emits numeric counters like `violations_total`, `passes_total`,
 * `incomplete_total` — this caused divergence: a check that surfaced 14
 * issues across 4 invocations could end up with `details.violations_total`
 * reflecting only the FIRST invocation (often 0), making issues+details
 * contradict each other.
 *
 * The contract: numeric details fields are SUMMED (additive — they're
 * counters), boolean fields are OR-ed, arrays are concatenated, and
 * scalars (strings, version stamps) prefer the first non-undefined value.
 */
describe("mergeCheckResult — details aggregation across (route × viewport)", () => {
  function mkResult(overrides: Partial<CheckResult> = {}): CheckResult {
    return {
      id: "accessibility",
      status: "PASS",
      issues: [],
      evidence: {},
      duration_ms: 0,
      ...overrides,
    };
  }

  it("sums numeric details fields across invocations (the accessibility violations_total bug)", () => {
    const aggregate = new Map<string, CheckResult>();

    // Invocation 1: clean route — no violations.
    mergeCheckResult(
      aggregate,
      mkResult({
        details: { axe_version: "4.11.1", threshold: "serious", violations_total: 0, passes_total: 35, incomplete_total: 2 },
      }),
    );

    // Invocation 2: 5 violations on this route.
    mergeCheckResult(
      aggregate,
      mkResult({
        status: "FAIL",
        issues: [
          { route: "/x", message: "[serious] color-contrast: foo", severity: "error" },
          { route: "/x", message: "[serious] aria-required: bar", severity: "error" },
          { route: "/x", message: "[moderate] landmark: baz", severity: "warning" },
          { route: "/x", message: "[serious] heading-order: qux", severity: "error" },
          { route: "/x", message: "[critical] image-alt: foo2", severity: "error" },
        ],
        details: { axe_version: "4.11.1", threshold: "serious", violations_total: 5, passes_total: 30, incomplete_total: 1 },
      }),
    );

    // Invocation 3: 9 more violations.
    mergeCheckResult(
      aggregate,
      mkResult({
        status: "FAIL",
        issues: Array.from({ length: 9 }, (_, i) => ({
          route: "/y",
          message: `[serious] rule-${i}: msg-${i}`,
          severity: "error" as const,
        })),
        details: { axe_version: "4.11.1", threshold: "serious", violations_total: 9, passes_total: 26, incomplete_total: 3 },
      }),
    );

    const merged = aggregate.get("accessibility");
    expect(merged).toBeDefined();
    // 14 total issues across all invocations.
    expect(merged!.issues).toHaveLength(14);
    // details.violations_total MUST equal the sum, not the first-wins value of 0.
    expect((merged!.details as Record<string, unknown>).violations_total).toBe(14);
    expect((merged!.details as Record<string, unknown>).passes_total).toBe(35 + 30 + 26);
    expect((merged!.details as Record<string, unknown>).incomplete_total).toBe(2 + 1 + 3);
  });

  it("issue count matches details.violations_total (minus suppressed) for the accessibility check", () => {
    const aggregate = new Map<string, CheckResult>();

    // Invocation 1: 3 violations, 1 suppressed → issues=2, details.violations_total=3.
    mergeCheckResult(
      aggregate,
      mkResult({
        status: "FAIL",
        issues: [
          { route: "/", message: "[serious] a", severity: "error" },
          { route: "/", message: "[serious] b", severity: "error" },
        ],
        suppressed_issue_count: 1,
        details: { violations_total: 3, axe_version: "4.11.1" },
      }),
    );

    // Invocation 2: 4 violations, 0 suppressed → issues=4, details.violations_total=4.
    mergeCheckResult(
      aggregate,
      mkResult({
        status: "FAIL",
        issues: [
          { route: "/x", message: "[serious] c", severity: "error" },
          { route: "/x", message: "[serious] d", severity: "error" },
          { route: "/x", message: "[serious] e", severity: "error" },
          { route: "/x", message: "[serious] f", severity: "error" },
        ],
        details: { violations_total: 4, axe_version: "4.11.1" },
      }),
    );

    const merged = aggregate.get("accessibility")!;
    expect(merged.issues.length + (merged.suppressed_issue_count ?? 0)).toBe(
      (merged.details as Record<string, unknown>).violations_total,
    );
  });

  it("preserves first-wins for scalar string fields (version stamps, threshold names)", () => {
    const aggregate = new Map<string, CheckResult>();
    mergeCheckResult(
      aggregate,
      mkResult({ details: { axe_version: "4.11.1", threshold: "serious", violations_total: 0 } }),
    );
    // Hypothetical: second invocation reports a different version (shouldn't happen in
    // practice because axe is the same engine across invocations; but the merge
    // semantics must be deterministic). First-wins for the string.
    mergeCheckResult(
      aggregate,
      mkResult({ details: { axe_version: "4.11.2", threshold: "moderate", violations_total: 0 } }),
    );
    const merged = aggregate.get("accessibility")!;
    expect((merged.details as Record<string, unknown>).axe_version).toBe("4.11.1");
    expect((merged.details as Record<string, unknown>).threshold).toBe("serious");
  });

  it("OR-merges boolean fields (e.g., scripts_capped from retire-js)", () => {
    const aggregate = new Map<string, CheckResult>();
    mergeCheckResult(
      aggregate,
      mkResult({ id: "retire-js", details: { scripts_scanned: 30, scripts_capped: false, vulnerabilities_total: 0 } }),
    );
    mergeCheckResult(
      aggregate,
      mkResult({ id: "retire-js", details: { scripts_scanned: 50, scripts_capped: true, vulnerabilities_total: 2 } }),
    );
    const merged = aggregate.get("retire-js")!;
    expect((merged.details as Record<string, unknown>).scripts_scanned).toBe(80);
    expect((merged.details as Record<string, unknown>).scripts_capped).toBe(true);
    expect((merged.details as Record<string, unknown>).vulnerabilities_total).toBe(2);
  });

  it("preserves the existing errors[] array concatenation contract for console-errors", () => {
    const aggregate = new Map<string, CheckResult>();
    mergeCheckResult(
      aggregate,
      mkResult({
        id: "console-errors",
        details: {
          errors: [
            { route: "/", message: "TypeError on /a", stage: "mount" },
          ],
        },
      }),
    );
    mergeCheckResult(
      aggregate,
      mkResult({
        id: "console-errors",
        details: {
          errors: [
            { route: "/x", message: "TypeError on /b", stage: "interaction" },
          ],
        },
      }),
    );
    const merged = aggregate.get("console-errors")!;
    const errs = (merged.details as Record<string, unknown>).errors as unknown[];
    expect(errs).toHaveLength(2);
  });
});
