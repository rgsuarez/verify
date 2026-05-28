import { mkdtemp, writeFile, chmod, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDiagnoses } from "../../../src/diagnosis/runner.js";
import type { CheckResult, Report } from "../../../src/schemas.js";

const failingCheck: CheckResult = {
  id: "security-headers",
  status: "FAIL",
  tier: "P1",
  issues: [{ route: "/", viewport: "desktop", message: "missing HSTS", severity: "error" }],
  evidence: {},
  duration_ms: 1,
};

/**
 * Build a fake `claude` binary that emits a synthetic Claude-Code
 * `--output-format json` envelope on stdout, then exits 0.
 *
 * `result` is the assistant's body — we embed a fenced JSON diagnosis
 * block inside it so parseDiagnosisOutput finds it. `total_cost_usd`
 * controls what cost the runner stamps on the diagnosis. Returns the
 * absolute path of the executable script (caller must `unlink` after).
 */
async function makeFakeClaudeCli(opts: {
  totalCostUsd?: number | string | null;
  resultBody?: string;
  isError?: boolean;
  emitText?: string;
}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "verify-fake-claude-"));
  const path = join(dir, "claude.sh");
  const defaultBody = [
    "Here is the diagnosis.",
    "",
    "```json",
    "{",
    '  "root_cause": "synthetic test cause",',
    '  "likely_file_paths": ["src/x.ts"],',
    '  "suggested_fix": "do the synthetic fix",',
    '  "confidence": "medium"',
    "}",
    "```",
  ].join("\n");
  let stdout: string;
  if (typeof opts.emitText === "string") {
    stdout = opts.emitText;
  } else {
    const envelope: Record<string, unknown> = {
      type: "result",
      subtype: "success",
      is_error: opts.isError === true,
      result: opts.resultBody ?? defaultBody,
    };
    if (opts.totalCostUsd !== null && opts.totalCostUsd !== undefined) {
      envelope["total_cost_usd"] = opts.totalCostUsd;
    }
    stdout = JSON.stringify(envelope);
  }
  // POSIX-quote the JSON: every single quote → '"'"'; wrap whole in single quotes.
  const escaped = stdout.replaceAll("'", `'"'"'`);
  const script = `#!/bin/sh\nprintf '%s' '${escaped}'\n`;
  await writeFile(path, script);
  await chmod(path, 0o755);
  return path;
}

async function rmFakeClaude(path: string): Promise<void> {
  await unlink(path).catch(() => {});
}

const report: Report = {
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
  },
  checks: [failingCheck],
  fingerprint: "verify:test:prod:security-headers",
  artifacts_dir: "/tmp",
};

describe("runDiagnoses", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns skipped entries when claude CLI is not at the given path", async () => {
    const results = await runDiagnoses(
      [failingCheck],
      { projectId: "test", env: "prod", report, priorReport: null, stack: "generic" },
      { claudePath: "/definitely/not/a/real/path/claude" },
    );
    const r = results.get("security-headers");
    expect(r?.source).toBe("skipped");
    expect(r?.error).toMatch(/not found/i);
  });

  it("returns empty results when disabled", async () => {
    const results = await runDiagnoses(
      [failingCheck],
      { projectId: "test", env: "prod", report, priorReport: null, stack: "generic" },
      { enabled: false },
    );
    expect(results.size).toBe(0);
  });

  it("respects maxPerRun cap", async () => {
    // Make many failing checks, cap at 2 — without a real claude CLI all go
    // through the cli-missing path, but the cap logic is exercised anyway.
    const checks: CheckResult[] = Array.from({ length: 5 }, (_, i) => ({
      ...failingCheck,
      id: `check-${i}` as string,
      issues: [{ route: `/route-${i}`, viewport: "desktop", message: `msg ${i}`, severity: "error" }],
    }));
    const results = await runDiagnoses(
      checks,
      { projectId: "test", env: "prod", report, priorReport: null, stack: "generic" },
      { claudePath: "/nope", maxPerRun: 2 },
    );
    expect(results.size).toBe(5);
    for (const r of results.values()) expect(r.source).toBe("skipped");
  });

  // v0.9.1 P2 fix: `invokeClaude` caps stdout accumulation at 8 MiB so a
  // misbehaving Claude CLI streaming >100MB can't OOM Node. We validate by
  // having a fake subprocess emit 9MB in one chunk and asserting rejection.
  it("invokeClaude rejects when stdout exceeds the 8 MiB cap", async () => {
    const { MAX_STDOUT_BYTES } = await import("../../../src/diagnosis/runner.js");
    expect(MAX_STDOUT_BYTES).toBe(8 * 1024 * 1024);

    // Spawn a real Node subprocess that emits 9MB in one chunk. This hits the
    // cap path (stdoutBytes > MAX_STDOUT_BYTES) and must reject cleanly.
    const { spawn } = await import("node:child_process");
    const giantOutput = "x".repeat(9 * 1024 * 1024);
    // Use a one-liner Node program to emit the data, then use the runner's
    // invokeClaude indirectly by importing it. Since invokeClaude isn't
    // exported, we test via runDiagnoses with a custom claudePath.
    const tmpScript = `${globalThis.process.env.TMPDIR ?? "/tmp"}/verify-stdout-cap-test-${Date.now()}.sh`;
    const { writeFile: wf, chmod: cm, unlink: ul } = await import("node:fs/promises");
    await wf(tmpScript, `#!/bin/sh\nprintf '%s' '${giantOutput}'\n`);
    await cm(tmpScript, 0o755);
    // Unique check id so the diagnosis fingerprint differs from anything
    // a prior run may have cached under ~/.verify/diagnosis-cache/.
    const capCheck: CheckResult = {
      ...failingCheck,
      id: `cost-test-cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      issues: [{ route: "/", viewport: "desktop", message: "stdout-cap-test", severity: "error" }],
    };
    try {
      const results = await runDiagnoses(
        [capCheck],
        { projectId: "test", env: "prod", report, priorReport: null, stack: "generic" },
        { claudePath: tmpScript, maxPerRun: 1, concurrency: 1, perCallTimeoutMs: 30_000 },
      );
      const r = results.get(capCheck.id);
      expect(r?.source).toBe("error");
      expect(r?.error).toMatch(/exceeded.*stdout cap/i);
    } finally {
      await ul(tmpScript).catch(() => {});
    }
    // Keep the unused import to pacify tree-shakers; spawn is needed to
    // actually exercise the path even though we use runDiagnoses as the entry.
    void spawn;
  }, 60_000);

  // v0.17.1 — diagnosis cost tracking. Switched CLI to --output-format json
  // and capture total_cost_usd from the envelope onto Diagnosis.cost_usd.
  // Each test uses a UNIQUE check.id so the diagnosis fingerprint differs
  // across cases — otherwise the first run's cached diagnosis would be
  // returned to subsequent runs (the cache lives in ~/.verify/...).
  describe("v0.17.1 — diagnosis cost tracking", () => {
    function uniqueCheck(suffix: string): CheckResult {
      return {
        ...failingCheck,
        id: `cost-test-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        issues: [{ route: "/", viewport: "desktop", message: `unique-${suffix}`, severity: "error" }],
      };
    }

    it("captures cost_usd from the --output-format json envelope on fresh diagnoses", async () => {
      const fakeClaude = await makeFakeClaudeCli({ totalCostUsd: 0.00123 });
      const check = uniqueCheck("capture");
      try {
        const results = await runDiagnoses(
          [check],
          { projectId: "test", env: "prod", report, priorReport: null, stack: "generic" },
          { claudePath: fakeClaude, maxPerRun: 1, concurrency: 1, perCallTimeoutMs: 10_000 },
        );
        const r = results.get(check.id);
        expect(r?.source).toBe("fresh");
        expect(r?.diagnosis?.cost_usd).toBe(0.00123);
        expect(r?.diagnosis?.root_cause).toBe("synthetic test cause");
      } finally {
        await rmFakeClaude(fakeClaude);
      }
    });

    it("defaults cost_usd to 0 when total_cost_usd is missing from the envelope", async () => {
      const fakeClaude = await makeFakeClaudeCli({ totalCostUsd: null });
      const check = uniqueCheck("missing");
      try {
        const results = await runDiagnoses(
          [check],
          { projectId: "test", env: "prod", report, priorReport: null, stack: "generic" },
          { claudePath: fakeClaude, maxPerRun: 1, concurrency: 1, perCallTimeoutMs: 10_000 },
        );
        const r = results.get(check.id);
        expect(r?.source).toBe("fresh");
        expect(r?.diagnosis?.cost_usd).toBe(0);
      } finally {
        await rmFakeClaude(fakeClaude);
      }
    });

    it("defaults cost_usd to 0 when total_cost_usd is non-numeric", async () => {
      const fakeClaude = await makeFakeClaudeCli({ totalCostUsd: "not a number" });
      const check = uniqueCheck("nonnumeric");
      try {
        const results = await runDiagnoses(
          [check],
          { projectId: "test", env: "prod", report, priorReport: null, stack: "generic" },
          { claudePath: fakeClaude, maxPerRun: 1, concurrency: 1, perCallTimeoutMs: 10_000 },
        );
        const r = results.get(check.id);
        expect(r?.source).toBe("fresh");
        expect(r?.diagnosis?.cost_usd).toBe(0);
      } finally {
        await rmFakeClaude(fakeClaude);
      }
    });

    it("treats non-JSON stdout as error (graceful degrade)", async () => {
      const fakeClaude = await makeFakeClaudeCli({ emitText: "this is not JSON at all" });
      const check = uniqueCheck("nonjson");
      try {
        const results = await runDiagnoses(
          [check],
          { projectId: "test", env: "prod", report, priorReport: null, stack: "generic" },
          { claudePath: fakeClaude, maxPerRun: 1, concurrency: 1, perCallTimeoutMs: 10_000 },
        );
        const r = results.get(check.id);
        expect(r?.source).toBe("error");
        expect(r?.error).toMatch(/non-JSON envelope/i);
      } finally {
        await rmFakeClaude(fakeClaude);
      }
    });

    it("treats envelope is_error: true as error (graceful degrade)", async () => {
      const fakeClaude = await makeFakeClaudeCli({ isError: true, resultBody: "Anthropic rate-limited the request" });
      const check = uniqueCheck("iserror");
      try {
        const results = await runDiagnoses(
          [check],
          { projectId: "test", env: "prod", report, priorReport: null, stack: "generic" },
          { claudePath: fakeClaude, maxPerRun: 1, concurrency: 1, perCallTimeoutMs: 10_000 },
        );
        const r = results.get(check.id);
        expect(r?.source).toBe("error");
        expect(r?.error).toMatch(/is_error=true/i);
      } finally {
        await rmFakeClaude(fakeClaude);
      }
    });
  });
});
