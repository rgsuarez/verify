import { describe, expect, it } from "vitest";

import { TIER_ORDER, tierAtLeast } from "../../src/schemas.js";
import { ALL_CHECKS } from "../../src/checks/registry.js";

describe("Tier ordering", () => {
  it("TIER_ORDER is P0..P4, most severe first", () => {
    expect(TIER_ORDER).toEqual(["P0", "P1", "P2", "P3", "P4"]);
  });

  it("tierAtLeast: P0 meets any gate", () => {
    expect(tierAtLeast("P0", "P0")).toBe(true);
    expect(tierAtLeast("P0", "P1")).toBe(true);
    expect(tierAtLeast("P0", "P4")).toBe(true);
  });

  it("tierAtLeast: P2 meets P2 or weaker gate but not P1/P0", () => {
    expect(tierAtLeast("P2", "P0")).toBe(false);
    expect(tierAtLeast("P2", "P1")).toBe(false);
    expect(tierAtLeast("P2", "P2")).toBe(true);
    expect(tierAtLeast("P2", "P3")).toBe(true);
    expect(tierAtLeast("P2", "P4")).toBe(true);
  });

  it("tierAtLeast: P4 only meets P4 gate", () => {
    expect(tierAtLeast("P4", "P0")).toBe(false);
    expect(tierAtLeast("P4", "P3")).toBe(false);
    expect(tierAtLeast("P4", "P4")).toBe(true);
  });
});

describe("Check tier declarations", () => {
  // v0.14.0 — console-errors derives its tier per-issue from
  // expectations.console_errors.tier_by_stage (mount=P0, interaction=P1,
  // warning=P2 by default), so it intentionally omits a static authoring-time
  // tier. The orchestrator picks up the stamped result.tier (worst-of), and
  // when no issues are present the standard DEFAULT_TIER fallback applies.
  const SELF_TIERED_CHECKS = new Set(["console-errors"]);

  it("every shipped check declares a tier (except self-tiered checks)", () => {
    for (const check of ALL_CHECKS) {
      if (SELF_TIERED_CHECKS.has(check.id)) {
        expect(check.tier, `self-tiered check '${check.id}' should NOT declare a static tier`).toBeUndefined();
        continue;
      }
      expect(check.tier, `check '${check.id}' is missing a tier`).toBeDefined();
      expect(TIER_ORDER).toContain(check.tier);
    }
  });

  it("revenue-blocker checks (P0) include unrendered-tokens, mixed-content, canonical-host, form-submission, auth-flow, dependency-cve, retire-js, stripe-checkout-{test,live}", () => {
    const p0 = ALL_CHECKS.filter((c) => c.tier === "P0").map((c) => c.id).sort();
    // stripe-checkout-test + stripe-checkout-live are P0 by default — broken
    // checkout is the canonical revenue blocker (added v0.13.0). dependency-cve
    // was added v0.12.0. retire-js (added v0.17.0) is P0 because frontend-loaded
    // CVEs are the same severity class as lockfile CVEs — they affect every visitor.
    expect(p0).toEqual([
      "auth-flow",
      "canonical-host",
      "dependency-cve",
      "form-submission",
      "mixed-content",
      "retire-js",
      // signing-ceremony-happy-path is P0 (added v0.15.0) — broken signing
      // ceremony = customers cannot complete contracts.
      "signing-ceremony-happy-path",
      "stripe-checkout-live",
      "stripe-checkout-test",
      "unrendered-tokens",
    ]);
  });

  it("hygiene-only findings (P4) don't drown out real signals", () => {
    const p4 = ALL_CHECKS.filter((c) => c.tier === "P4").map((c) => c.id);
    expect(p4).toContain("resource-404");
    expect(p4.length).toBeLessThanOrEqual(3);
  });
});

describe("tier_overrides (F4)", () => {
  it("manifest tier_overrides is additive in the schema", async () => {
    const { ManifestSchema } = await import("../../src/schemas.js");
    const r = ManifestSchema.safeParse({
      version: "1",
      project_id: "test",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      tier_overrides: { "broken-links": "P1", "visual-regression": "P0" },
    });
    expect(r.success).toBe(true);
  });

  it("rejects invalid tier values", async () => {
    const { ManifestSchema } = await import("../../src/schemas.js");
    const r = ManifestSchema.safeParse({
      version: "1",
      project_id: "test",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      tier_overrides: { "broken-links": "CRITICAL" },
    });
    expect(r.success).toBe(false);
  });

  it("tier_overrides is optional (backcompat)", async () => {
    const { ManifestSchema } = await import("../../src/schemas.js");
    const r = ManifestSchema.safeParse({
      version: "1",
      project_id: "test",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
    });
    expect(r.success).toBe(true);
  });
});
