import { describe, expect, it } from "vitest";

import { deriveExitCode, deriveStatus } from "../../src/runner/orchestrator.js";
import type { CheckResult, Tier } from "../../src/schemas.js";

/**
 * v0.11.1 — the coherence contract.
 *
 * Exit code and report.status MUST agree by construction. This file pins the
 * isomorphism for every meaningful (check-fails, failOnTier) combination so
 * any future refactor that would reintroduce disagreement fails the suite.
 *
 * The contract:
 *   ERROR                → exit 2
 *   FAIL                 → exit 1
 *   PASS | PASS_WITH_WARNINGS → exit 0
 *
 * And deriveStatus' own rules:
 *   any ERROR check     → ERROR
 *   zero FAILs          → PASS
 *   some FAILs, no gate → FAIL
 *   some FAILs, gate set, any FAIL ≥ gate tier → FAIL
 *   some FAILs, gate set, all FAILs < gate tier → PASS_WITH_WARNINGS
 *
 * The test body is exhaustive across the meaningful space: P0..P4 at each
 * slot × gate P0..P4 + no gate × 0/1/many fails. If any cell violates
 * `exitCode === f(status)`, the suite fails.
 */

function mkCheck(id: string, status: CheckResult["status"], tier?: Tier): CheckResult {
  return {
    id,
    status,
    ...(tier !== undefined ? { tier } : {}),
    issues: status === "FAIL" || status === "ERROR" ? [{ route: "/", message: `${id} ${status}`, severity: "error" }] : [],
    evidence: {},
    duration_ms: 1,
  };
}

const ALL_TIERS: Tier[] = ["P0", "P1", "P2", "P3", "P4"];

describe("coherence contract (v0.11.1)", () => {
  it("deriveExitCode is a pure 1:1 map of status", () => {
    expect(deriveExitCode("ERROR")).toBe(2);
    expect(deriveExitCode("FAIL")).toBe(1);
    expect(deriveExitCode("PASS_WITH_WARNINGS")).toBe(0);
    expect(deriveExitCode("PASS")).toBe(0);
  });

  it("any ERROR check dominates — status=ERROR, exit=2", () => {
    const checks = [mkCheck("a", "PASS"), mkCheck("b", "ERROR")];
    const status = deriveStatus(checks);
    expect(status).toBe("ERROR");
    expect(deriveExitCode(status)).toBe(2);
  });

  it("zero FAILs and no ERRORs → PASS / exit 0", () => {
    const checks = [mkCheck("a", "PASS"), mkCheck("b", "SKIP"), mkCheck("c", "PASS")];
    const status = deriveStatus(checks);
    expect(status).toBe("PASS");
    expect(deriveExitCode(status)).toBe(0);
  });

  it("any FAIL with no gate → FAIL / exit 1", () => {
    const checks = [mkCheck("a", "PASS"), mkCheck("b", "FAIL", "P4")];
    const status = deriveStatus(checks);
    expect(status).toBe("FAIL");
    expect(deriveExitCode(status)).toBe(1);
  });

  it("exhaustive: for every (failTier, gate) cell, status ↔ exit code is coherent", () => {
    let cells = 0;
    for (const failTier of ALL_TIERS) {
      for (const gate of [undefined, ...ALL_TIERS] as Array<Tier | undefined>) {
        cells += 1;
        const checks = [mkCheck("only-fail", "FAIL", failTier)];
        const status = deriveStatus(checks, gate);
        const exit = deriveExitCode(status);

        // Contract: exit code maps from status with no additional inputs.
        if (status === "FAIL" || status === "ERROR") {
          expect(exit).toBeGreaterThan(0);
        } else {
          expect(exit).toBe(0);
        }

        // Cell-specific expectations — no gate means any FAIL → FAIL.
        if (gate === undefined) {
          expect(status).toBe("FAIL");
          expect(exit).toBe(1);
          continue;
        }

        // Gate set: blocking iff failTier index (0=P0) ≤ gate index.
        const failIdx = ALL_TIERS.indexOf(failTier);
        const gateIdx = ALL_TIERS.indexOf(gate);
        const shouldBlock = failIdx <= gateIdx;
        if (shouldBlock) {
          expect(status).toBe("FAIL");
          expect(exit).toBe(1);
        } else {
          expect(status).toBe("PASS_WITH_WARNINGS");
          expect(exit).toBe(0);
        }
      }
    }
    expect(cells).toBe(5 * 6); // 5 fail tiers × (5 gates + 1 no-gate)
  });

  it("multiple FAILs: any at-or-above gate trips the gate", () => {
    // Mix of P0 + P3 + P4 fails with gate P1. P0 is MORE severe than gate
    // (index 0 ≤ 1) → blocking → FAIL.
    const checks = [mkCheck("a", "FAIL", "P0"), mkCheck("b", "FAIL", "P3"), mkCheck("c", "FAIL", "P4")];
    const status = deriveStatus(checks, "P1");
    expect(status).toBe("FAIL");
    expect(deriveExitCode(status)).toBe(1);
  });

  it("multiple FAILs all less severe than gate → PASS_WITH_WARNINGS", () => {
    // P3+P4 fails with gate P1. P3 index=3 > P1 index=1 → NOT blocking.
    // P4 index=4 > P1 index=1 → NOT blocking. All tolerated.
    const checks = [mkCheck("a", "FAIL", "P3"), mkCheck("b", "FAIL", "P4"), mkCheck("c", "PASS")];
    const status = deriveStatus(checks, "P1");
    expect(status).toBe("PASS_WITH_WARNINGS");
    expect(deriveExitCode(status)).toBe(0);
  });

  it("check without explicit tier (P2 default) is TOLERATED under a stricter P1 gate", () => {
    // P2 is LESS severe than P1 (gate). At-or-above gate means index ≤ gate index.
    // P2 index=2, P1 index=1 → 2 ≤ 1 is false → NOT blocking → tolerated.
    const checks = [mkCheck("a", "FAIL")];
    const status = deriveStatus(checks, "P1");
    expect(status).toBe("PASS_WITH_WARNINGS");
  });

  it("check without explicit tier (P2 default) BLOCKS under a looser P3 gate", () => {
    // P2 index=2, P3 index=3 → 2 ≤ 3 is true → blocking → FAIL.
    const checks = [mkCheck("a", "FAIL")];
    const status = deriveStatus(checks, "P3");
    expect(status).toBe("FAIL");
  });

  it("ERROR beats everything — even under the loosest gate", () => {
    const checks = [mkCheck("a", "ERROR"), mkCheck("b", "FAIL", "P4"), mkCheck("c", "PASS")];
    const status = deriveStatus(checks, "P4");
    expect(status).toBe("ERROR");
    expect(deriveExitCode(status)).toBe(2);
  });
});
