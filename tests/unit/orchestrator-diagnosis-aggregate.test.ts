import { describe, expect, it } from "vitest";

import { computeDiagnosisTotalCost } from "../../src/runner/orchestrator.js";
import type { CheckResult } from "../../src/schemas.js";

function makeCheck(id: string, costUsd: number | undefined): CheckResult {
  const base: CheckResult = {
    id,
    status: "FAIL",
    issues: [{ route: "/", viewport: "desktop", message: "x", severity: "error" }],
    evidence: {},
    duration_ms: 1,
  };
  if (costUsd === undefined) return base;
  return {
    ...base,
    diagnosis: {
      root_cause: "synthetic",
      likely_file_paths: [],
      suggested_fix: "synthetic",
      confidence: "low",
      cost_usd: costUsd,
    },
  };
}

describe("computeDiagnosisTotalCost — v0.17.1", () => {
  it("returns undefined when no checks have diagnoses", () => {
    const checks = [makeCheck("a", undefined), makeCheck("b", undefined)];
    expect(computeDiagnosisTotalCost(checks)).toBeUndefined();
  });

  it("returns undefined when all diagnoses lack cost_usd (cache-hit case)", () => {
    const checks = [makeCheck("a", undefined)];
    // diagnosis present but cost_usd stripped — simulate cache-hit
    checks[0]!.diagnosis = {
      root_cause: "x",
      likely_file_paths: [],
      suggested_fix: "y",
      confidence: "low",
    };
    expect(computeDiagnosisTotalCost(checks)).toBeUndefined();
  });

  it("returns undefined when all costs are zero", () => {
    const checks = [makeCheck("a", 0), makeCheck("b", 0)];
    expect(computeDiagnosisTotalCost(checks)).toBeUndefined();
  });

  it("sums fresh diagnosis costs across checks", () => {
    const checks = [
      makeCheck("a", 0.001),
      makeCheck("b", 0.002),
      makeCheck("c", 0.003),
    ];
    expect(computeDiagnosisTotalCost(checks)).toBeCloseTo(0.006, 6);
  });

  it("ignores checks without diagnosis when summing", () => {
    const checks = [makeCheck("a", 0.05), makeCheck("b", undefined), makeCheck("c", 0.10)];
    expect(computeDiagnosisTotalCost(checks)).toBeCloseTo(0.15, 6);
  });

  it("treats absent cost_usd as zero (mixed cache + fresh)", () => {
    const checks = [makeCheck("a", undefined), makeCheck("b", 0.25)];
    // a's diagnosis present but cost stripped (cache hit)
    checks[0]!.diagnosis = {
      root_cause: "x",
      likely_file_paths: [],
      suggested_fix: "y",
      confidence: "low",
    };
    expect(computeDiagnosisTotalCost(checks)).toBeCloseTo(0.25, 6);
  });
});
