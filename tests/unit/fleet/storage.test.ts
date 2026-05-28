import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openDb, readTrend, recordReport, resetDb } from "../../../src/fleet/storage.js";
import type { Report } from "../../../src/schemas.js";
import type { Logger } from "../../../src/util/logger.js";

function mkReport(overrides: Partial<Report> = {}): Report {
  return {
    version: "1",
    project_id: "test",
    env: "prod",
    started_at: "2026-04-15T00:00:00.000Z",
    ended_at: "2026-04-15T00:00:10.000Z",
    duration_ms: 10_000,
    status: "PASS",
    summary: {
      checks_run: 2,
      checks_passed: 2,
      checks_failed: 0,
      checks_error: 0,
      checks_skipped: 0,
      routes_checked: 1,
      viewports_checked: 1,
    },
    checks: [
      {
        id: "console-errors",
        status: "PASS",
        tier: "P1",
        issues: [],
        evidence: {},
        duration_ms: 120,
      },
    ],
    fingerprint: "verify:test:prod:",
    artifacts_dir: "/tmp/run-x",
    ...overrides,
  };
}

describe("fleet storage (SQLite dual-write)", () => {
  let dbPath: string;

  beforeEach(async () => {
    const dir = await mkdtemp(join(tmpdir(), "verify-history-"));
    dbPath = join(dir, "history.db");
    resetDb();
  });

  afterEach(() => {
    resetDb();
  });

  it("records a run and returns it via readTrend", () => {
    recordReport(mkReport(), undefined, dbPath);
    const trend = readTrend("2026-04-01T00:00:00.000Z", dbPath);
    expect(trend).toHaveLength(1);
    expect(trend[0]?.points).toHaveLength(1);
    expect(trend[0]?.points[0]?.status).toBe("PASS");
  });

  it("records issues per check as findings", () => {
    const report = mkReport({
      status: "FAIL",
      checks: [
        {
          id: "security-headers",
          status: "FAIL",
          tier: "P1",
          issues: [
            { route: "/", viewport: "desktop", message: "missing HSTS", severity: "error" },
            { route: "/", viewport: "mobile", message: "missing HSTS", severity: "error" },
          ],
          evidence: {},
          duration_ms: 50,
        },
      ],
    });
    recordReport(report, undefined, dbPath);

    // Read back via a raw query
    const db = openDb(dbPath);
    const findings = db.prepare("SELECT COUNT(*) as c FROM findings").get() as { c: number };
    expect(findings.c).toBe(2);
  });

  it("filters readTrend by since timestamp", () => {
    const old = mkReport({ ended_at: "2026-03-01T00:00:00.000Z" });
    const recent = mkReport({ ended_at: "2026-04-15T12:00:00.000Z" });
    recordReport(old, undefined, dbPath);
    recordReport(recent, undefined, dbPath);
    const trend = readTrend("2026-04-01T00:00:00.000Z", dbPath);
    expect(trend[0]?.points).toHaveLength(1);
    expect(trend[0]?.points[0]?.ts).toBe("2026-04-15T12:00:00.000Z");
  });

  it("groups time-series per (project, env)", () => {
    recordReport(mkReport({ project_id: "a", env: "prod" }), undefined, dbPath);
    recordReport(mkReport({ project_id: "a", env: "staging" }), undefined, dbPath);
    recordReport(mkReport({ project_id: "b", env: "prod" }), undefined, dbPath);
    const trend = readTrend("2026-04-01T00:00:00.000Z", dbPath);
    expect(trend).toHaveLength(3);
  });

  it("never throws on write failures (best-effort)", () => {
    // Pass an invalid-path — underlying mkdir + db open should swallow
    expect(() =>
      recordReport(mkReport(), undefined, "/dev/null/definitely-not-a-directory/bad.db"),
    ).not.toThrow();
  });

  it("logs fleet.storage.record_failed via provided logger when write fails", () => {
    // v0.9.1 P1 fix: previously SQLite write failures were silently swallowed;
    // now they surface through the injected logger for observability.
    const warnings: Array<{ msg: string; data: Record<string, unknown> | undefined }> = [];
    const fakeLogger = {
      debug: () => {},
      info: () => {},
      warn: (msg: string, data?: Record<string, unknown>) => warnings.push({ msg, data }),
      error: () => {},
      child: () => fakeLogger,
    } as unknown as Logger;

    recordReport(mkReport(), fakeLogger, "/dev/null/definitely-not-a-dir/bad.db");

    const hit = warnings.find((w) => w.msg === "fleet.storage.record_failed");
    expect(hit).toBeDefined();
    expect(typeof hit?.data?.error).toBe("string");
    expect(hit?.data?.db_path).toBe("/dev/null/definitely-not-a-dir/bad.db");
  });
});
