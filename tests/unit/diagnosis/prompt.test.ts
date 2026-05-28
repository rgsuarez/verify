import { describe, expect, it } from "vitest";

import { buildPrompt, diagnosisFingerprint, parseDiagnosisOutput } from "../../../src/diagnosis/prompt.js";
import type { CheckResult, Report } from "../../../src/schemas.js";

const baseCheck: CheckResult = {
  id: "security-headers",
  status: "FAIL",
  tier: "P1",
  issues: [
    {
      route: "/",
      viewport: "desktop",
      severity: "error",
      message: "missing required response header 'strict-transport-security'",
    },
  ],
  evidence: {},
  duration_ms: 120,
};

const baseReport: Report = {
  version: "1",
  project_id: "test",
  env: "prod",
  started_at: "2026-04-15T00:00:00.000Z",
  ended_at: "2026-04-15T00:00:10.000Z",
  duration_ms: 10_000,
  status: "FAIL",
  summary: {
    checks_run: 2,
    checks_passed: 1,
    checks_failed: 1,
    checks_error: 0,
    checks_skipped: 0,
    routes_checked: 1,
    viewports_checked: 1,
  },
  checks: [baseCheck, { id: "accessibility", status: "PASS", issues: [], evidence: {}, duration_ms: 0 }],
  fingerprint: "verify:test:prod:security-headers",
  artifacts_dir: "/tmp",
};

describe("diagnosis prompt assembly", () => {
  it("fingerprint is deterministic across identical inputs", () => {
    const fp1 = diagnosisFingerprint("test", "prod", baseCheck);
    const fp2 = diagnosisFingerprint("test", "prod", baseCheck);
    expect(fp1).toBe(fp2);
  });

  it("fingerprint changes when message changes (intentional cache invalidation)", () => {
    const fp1 = diagnosisFingerprint("test", "prod", baseCheck);
    const altered: CheckResult = {
      ...baseCheck,
      issues: [{ ...baseCheck.issues[0]!, message: "different message" }],
    };
    expect(diagnosisFingerprint("test", "prod", altered)).not.toBe(fp1);
  });

  it("buildPrompt includes project, env, stack, and issue sample", () => {
    const prompt = buildPrompt({
      projectId: "my-app",
      env: "prod_marketing",
      check: baseCheck,
      report: baseReport,
      priorReport: null,
      stack: "astro-4",
    });
    expect(prompt).toContain("project: my-app");
    expect(prompt).toContain("env: prod_marketing");
    expect(prompt).toContain("stack: astro-4");
    expect(prompt).toContain("check id: security-headers");
    expect(prompt).toContain("strict-transport-security");
  });

  it("buildPrompt flags regressions when prior run had this check passing", () => {
    const prior: Report = {
      ...baseReport,
      status: "PASS",
      checks: [{ ...baseCheck, status: "PASS", issues: [] }],
    };
    const prompt = buildPrompt({
      projectId: "test",
      env: "prod",
      check: baseCheck,
      report: baseReport,
      priorReport: prior,
      stack: "generic",
    });
    expect(prompt).toContain("this is a regression");
  });

  it("buildPrompt lists neighbour failing checks for cross-check context", () => {
    const reportWithExtraFailure: Report = {
      ...baseReport,
      checks: [
        baseCheck,
        { id: "console-errors", status: "FAIL", issues: [{ route: "/", message: "x", severity: "error" }], evidence: {}, duration_ms: 1 },
      ],
    };
    const prompt = buildPrompt({
      projectId: "test",
      env: "prod",
      check: baseCheck,
      report: reportWithExtraFailure,
      priorReport: null,
      stack: "generic",
    });
    expect(prompt).toContain("other failing checks in this run: console-errors");
  });

  it("buildPrompt includes DOM snippet when provided, truncated to 20k", () => {
    const domSnippet = "x".repeat(50_000);
    const prompt = buildPrompt({
      projectId: "test",
      env: "prod",
      check: baseCheck,
      report: baseReport,
      priorReport: null,
      stack: "generic",
      domSnippet,
    });
    // The snippet appears truncated
    const idx = prompt.indexOf("```html");
    expect(idx).toBeGreaterThan(0);
    const afterFence = prompt.slice(idx + 8);
    const endFence = afterFence.indexOf("```");
    expect(endFence).toBeLessThanOrEqual(20_002); // 20k + newline
  });

  it("parseDiagnosisOutput extracts JSON from a fenced block", () => {
    const raw = `Some preamble.

\`\`\`json
{
  "root_cause": "metadataBase missing in layout",
  "likely_file_paths": ["app/layout.tsx"],
  "suggested_fix": "add metadataBase: new URL(...)",
  "confidence": "high",
  "notes": "also check the domain constant"
}
\`\`\`

Trailing text.`;
    const d = parseDiagnosisOutput(raw);
    expect(d).not.toBeNull();
    expect(d?.root_cause).toBe("metadataBase missing in layout");
    expect(d?.confidence).toBe("high");
    expect(d?.likely_file_paths).toEqual(["app/layout.tsx"]);
  });

  it("parseDiagnosisOutput falls back to first bare JSON object", () => {
    const raw = `{"root_cause": "x", "likely_file_paths": [], "suggested_fix": "y", "confidence": "medium"}`;
    const d = parseDiagnosisOutput(raw);
    expect(d?.root_cause).toBe("x");
  });

  it("parseDiagnosisOutput returns null on unparseable output", () => {
    expect(parseDiagnosisOutput("not json at all")).toBeNull();
  });

  it("parseDiagnosisOutput coerces unknown confidence to low", () => {
    const raw = `{"root_cause":"x","likely_file_paths":[],"suggested_fix":"y","confidence":"super-sure"}`;
    const d = parseDiagnosisOutput(raw);
    expect(d?.confidence).toBe("low");
  });

  // v0.9.1 P0 fix: empty-string diagnosis fields used to crash the run at
  // ReportSchema.safeParse because DiagnosisSchema requires .min(1). The
  // parser must now fall back to sentinel values so the run completes.
  it("parseDiagnosisOutput falls back to sentinel when model returns empty root_cause", async () => {
    const { DiagnosisSchema } = await import("../../../src/schemas.js");
    const raw = `{"root_cause":"","likely_file_paths":[],"suggested_fix":"fix it","confidence":"low"}`;
    const d = parseDiagnosisOutput(raw);
    expect(d).not.toBeNull();
    expect(d?.root_cause).toBe("(model returned no root_cause)");
    // Critical: result must pass the zod schema or the orchestrator crashes.
    expect(DiagnosisSchema.safeParse(d).success).toBe(true);
  });

  it("parseDiagnosisOutput falls back when model returns empty suggested_fix", async () => {
    const { DiagnosisSchema } = await import("../../../src/schemas.js");
    const raw = `{"root_cause":"x","likely_file_paths":[],"suggested_fix":"","confidence":"low"}`;
    const d = parseDiagnosisOutput(raw);
    expect(d?.suggested_fix).toBe("(no fix suggested)");
    expect(DiagnosisSchema.safeParse(d).success).toBe(true);
  });

  it("parseDiagnosisOutput treats whitespace-only strings as empty", async () => {
    const { DiagnosisSchema } = await import("../../../src/schemas.js");
    const raw = `{"root_cause":"   \\n  ","likely_file_paths":[],"suggested_fix":"\\t","confidence":"low"}`;
    const d = parseDiagnosisOutput(raw);
    expect(d?.root_cause).toBe("(model returned no root_cause)");
    expect(d?.suggested_fix).toBe("(no fix suggested)");
    expect(DiagnosisSchema.safeParse(d).success).toBe(true);
  });

  it("parseDiagnosisOutput omits notes when whitespace-only", () => {
    const raw = `{"root_cause":"x","likely_file_paths":[],"suggested_fix":"y","confidence":"low","notes":"   "}`;
    const d = parseDiagnosisOutput(raw);
    expect(d?.notes).toBeUndefined();
  });

  // v0.14.0 — console-errors-specific addendum + structured stack frames in prompt.
  it("buildPrompt embeds the console-errors addendum when check.id === 'console-errors'", () => {
    const consoleErrorsCheck: CheckResult = {
      id: "console-errors",
      status: "FAIL",
      tier: "P0",
      issues: [
        {
          route: "/agreements",
          viewport: "desktop",
          browser: "chromium",
          severity: "error",
          stage: "mount",
          name: "TypeError",
          message: "TypeError: Cannot read properties of undefined (reading 'slice')",
          location: "src/components/AgreementCard.tsx:47:14",
          stack: [
            { file: "src/components/AgreementCard.tsx", line: 47, column: 14, function: "AgreementCard", source_mapped: true },
            { file: "src/pages/Agreements.tsx", line: 320, column: 8, function: "Agreements", source_mapped: true },
          ],
        },
      ],
      evidence: {},
      duration_ms: 50,
    };
    const prompt = buildPrompt({
      projectId: "my-app",
      env: "prod_portal",
      check: consoleErrorsCheck,
      report: { ...baseReport, checks: [consoleErrorsCheck] },
      priorReport: null,
      stack: "react-vite-6",
    });
    // Addendum present
    expect(prompt).toContain("Check-specific guidance: console-errors");
    expect(prompt).toContain("optional chaining (?.)");
    expect(prompt).toContain("Hydration failed");
    // Structured stack rendered with [source-mapped] marker
    expect(prompt).toContain("[source-mapped]");
    expect(prompt).toContain("AgreementCard");
    expect(prompt).toContain("Agreements.tsx:320");
    // Stage + name surfaced
    expect(prompt).toContain("stage: mount");
    expect(prompt).toContain("name: TypeError");
  });

  it("buildPrompt does NOT embed the console-errors addendum for other checks", () => {
    const prompt = buildPrompt({
      projectId: "test",
      env: "prod",
      check: baseCheck, // security-headers
      report: baseReport,
      priorReport: null,
      stack: "generic",
    });
    expect(prompt).not.toContain("Check-specific guidance: console-errors");
  });
});
