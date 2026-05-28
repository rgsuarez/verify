import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildRunDirPath,
  readPreviousReport,
  updateLatestSymlink,
  writeReport,
} from "../../../src/runner/evidence.js";
import type { Report } from "../../../src/schemas.js";

/**
 * Pins the env-scoping contract for baseline / diff lookup.
 *
 * Pre-fix, `runs/<project>/latest/report.json` was env-agnostic — a
 * `--env prod_marketing` run could find the most-recent
 * `--env prod_admin` report as its baseline and produce false
 * NEW/REGRESSED/RESOLVED classifications.
 *
 * Post-fix, the layout is `runs/<project>/<env>/<ts>/` and
 * `runs/<project>/<env>/latest/`. Two envs in the same project run
 * interleaved must each see only their own env's prior report as the
 * baseline.
 */
describe("baseline / diff lookup is scoped by (project_id, env)", () => {
  let workdir: string;

  beforeEach(async () => {
    workdir = await mkdtemp(join(tmpdir(), "verify-baseline-env-"));
  });

  afterEach(async () => {
    await rm(workdir, { recursive: true, force: true });
  });

  function fakeReport(env: string, status: "PASS" | "FAIL", marker: string): Report {
    const ts = new Date("2026-04-27T00:00:00Z").toISOString();
    return {
      version: "1",
      project_id: "test-project",
      env,
      started_at: ts,
      ended_at: ts,
      duration_ms: 1,
      status,
      summary: {
        checks_run: 1,
        checks_passed: status === "PASS" ? 1 : 0,
        checks_failed: status === "FAIL" ? 1 : 0,
        checks_error: 0,
        checks_skipped: 0,
        routes_checked: 1,
        viewports_checked: 1,
      },
      checks: [{ id: "marker-check", status, issues: [], evidence: {}, duration_ms: 1, details: { marker } }],
      fingerprint: `verify:test-project:${env}:${status === "FAIL" ? "marker-check" : ""}`,
      artifacts_dir: workdir,
    };
  }

  async function writeRunFor(env: string, ts: Date, report: Report): Promise<string> {
    const runDir = buildRunDirPath(workdir, "test-project", env, ts);
    await mkdir(runDir, { recursive: true });
    await writeReport({ root: runDir, screenshots: "", traces: "", hars: "", lighthouse: "", diffs: "", console: "" }, report);
    await updateLatestSymlink(runDir);
    return runDir;
  }

  it("env-scoped run dir layout includes env between project and timestamp", () => {
    const ts = new Date("2026-04-27T12:00:00Z");
    const dir = buildRunDirPath(workdir, "test-project", "prod_marketing", ts);
    expect(dir).toContain("/runs/test-project/prod_marketing/");
    // Sibling env must produce a sibling subtree, NOT a sibling timestamp under
    // the same env-less parent.
    const otherDir = buildRunDirPath(workdir, "test-project", "prod_admin", ts);
    expect(otherDir).toContain("/runs/test-project/prod_admin/");
    expect(otherDir).not.toContain("/runs/test-project/prod_marketing/");
  });

  it("readPreviousReport returns env-specific baseline (not the most-recent any-env)", async () => {
    // Interleaved sequence:
    //   t1: prod_marketing run A
    //   t2: prod_admin     run B
    //   t3: prod_marketing run C  ← when reading "previous for prod_marketing" we expect run A, NOT run B
    const t1 = new Date("2026-04-27T10:00:00Z");
    const t2 = new Date("2026-04-27T11:00:00Z");
    const t3 = new Date("2026-04-27T12:00:00Z");

    const reportA = fakeReport("prod_marketing", "PASS", "A-marketing");
    const reportB = fakeReport("prod_admin", "PASS", "B-admin");
    const reportC = fakeReport("prod_marketing", "PASS", "C-marketing");

    await writeRunFor("prod_marketing", t1, reportA);
    await writeRunFor("prod_admin", t2, reportB);

    // BEFORE writing C: ask "what's the baseline for prod_marketing?" — must be A.
    const baselineForMarketing = await readPreviousReport(workdir, "test-project", "prod_marketing");
    expect(baselineForMarketing).not.toBeNull();
    expect(baselineForMarketing!.env).toBe("prod_marketing");
    expect((baselineForMarketing!.checks[0]?.details as { marker?: string } | undefined)?.marker).toBe("A-marketing");

    // BEFORE writing C: ask "what's the baseline for prod_admin?" — must be B.
    const baselineForAdmin = await readPreviousReport(workdir, "test-project", "prod_admin");
    expect(baselineForAdmin).not.toBeNull();
    expect(baselineForAdmin!.env).toBe("prod_admin");
    expect((baselineForAdmin!.checks[0]?.details as { marker?: string } | undefined)?.marker).toBe("B-admin");

    // Write C. Now baseline-for-marketing should still be A (C is the current
    // run, not a baseline). But this is forward-looking: in production,
    // readPreviousReport is called BEFORE the current run writes its report.
    // Re-asserting the same expectations after C lands documents the symlink
    // behavior at the env-scoped level.
    await writeRunFor("prod_marketing", t3, reportC);
    const afterCMarketing = await readPreviousReport(workdir, "test-project", "prod_marketing");
    expect(afterCMarketing!.env).toBe("prod_marketing");
    // After C, latest for prod_marketing IS C — so this lookup returns C, not A.
    expect((afterCMarketing!.checks[0]?.details as { marker?: string } | undefined)?.marker).toBe("C-marketing");

    // Critical: prod_admin's baseline did NOT shift to prod_marketing's most-recent.
    const afterCAdmin = await readPreviousReport(workdir, "test-project", "prod_admin");
    expect(afterCAdmin!.env).toBe("prod_admin");
    expect((afterCAdmin!.checks[0]?.details as { marker?: string } | undefined)?.marker).toBe("B-admin");
  });

  it("readPreviousReport returns null when no env-specific baseline exists, even if other envs have runs", async () => {
    const t1 = new Date("2026-04-27T10:00:00Z");
    await writeRunFor("prod_admin", t1, fakeReport("prod_admin", "PASS", "admin-only"));

    // No prod_marketing run yet → baseline must be null. Pre-fix this would
    // have returned the prod_admin run.
    const baseline = await readPreviousReport(workdir, "test-project", "prod_marketing");
    expect(baseline).toBeNull();
  });
});
