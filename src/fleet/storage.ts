import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";

import type { Report } from "../schemas.js";
import { expanduser } from "../util/expanduser.js";
import type { Logger } from "../util/logger.js";

/**
 * SQLite dual-write for verify fleet observability. Runs alongside the
 * existing `~/.verify/events.jsonl` writer — the JSONL feed stays canonical
 * through v1.0.0 so existing `verify fleet` output is unchanged. This store
 * powers the v1.0.0 dashboard and `verify fleet --trend` time-series views.
 *
 * Schema:
 *   runs      — one row per report (ts, project, env, status, duration, fingerprint)
 *   checks    — one row per CheckResult (ts, project, env, check_id, status, tier)
 *   findings  — one row per Issue (ts, project, env, check_id, route, viewport, severity, message)
 *
 * Never throws at call time. Writes wrapped in a try/catch that logs-and-
 * drops so a SQLite I/O error can't fail a run.
 */

export const DEFAULT_DB_PATH = expanduser("~/.verify/history.db");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  project_id TEXT NOT NULL,
  env TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  run_dir TEXT NOT NULL,
  regression INTEGER NOT NULL DEFAULT 0,
  verify_version TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_project_env_ts ON runs (project_id, env, ts DESC);

CREATE TABLE IF NOT EXISTS checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  ts TEXT NOT NULL,
  project_id TEXT NOT NULL,
  env TEXT NOT NULL,
  check_id TEXT NOT NULL,
  status TEXT NOT NULL,
  tier TEXT,
  duration_ms INTEGER NOT NULL,
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_checks_run ON checks (run_id);
CREATE INDEX IF NOT EXISTS idx_checks_check_ts ON checks (check_id, ts DESC);

CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  check_row_id INTEGER NOT NULL,
  ts TEXT NOT NULL,
  project_id TEXT NOT NULL,
  env TEXT NOT NULL,
  check_id TEXT NOT NULL,
  route TEXT NOT NULL,
  viewport TEXT,
  browser TEXT,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  FOREIGN KEY (check_row_id) REFERENCES checks(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_findings_check_row ON findings (check_row_id);
`;

let cachedDb: Database.Database | null = null;
let cachedDbPath: string | null = null;

export function openDb(path: string = DEFAULT_DB_PATH): Database.Database {
  if (cachedDb !== null && cachedDbPath === path) return cachedDb;
  if (cachedDb !== null) cachedDb.close();
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  cachedDb = db;
  cachedDbPath = path;
  return db;
}

/**
 * Close and reset the cached DB. Useful in tests to move on to a fresh file.
 */
export function resetDb(): void {
  if (cachedDb !== null) {
    cachedDb.close();
    cachedDb = null;
    cachedDbPath = null;
  }
}

export function recordReport(report: Report, logger?: Logger, dbPath: string = DEFAULT_DB_PATH): void {
  try {
    const db = openDb(dbPath);
    const insertRun = db.prepare(
      `INSERT INTO runs (ts, project_id, env, status, duration_ms, fingerprint, run_dir, regression, verify_version)
       VALUES (@ts, @project_id, @env, @status, @duration_ms, @fingerprint, @run_dir, @regression, @verify_version)`,
    );
    const insertCheck = db.prepare(
      `INSERT INTO checks (run_id, ts, project_id, env, check_id, status, tier, duration_ms)
       VALUES (@run_id, @ts, @project_id, @env, @check_id, @status, @tier, @duration_ms)`,
    );
    const insertFinding = db.prepare(
      `INSERT INTO findings (check_row_id, ts, project_id, env, check_id, route, viewport, browser, severity, message)
       VALUES (@check_row_id, @ts, @project_id, @env, @check_id, @route, @viewport, @browser, @severity, @message)`,
    );

    const tx = db.transaction(() => {
      const runResult = insertRun.run({
        ts: report.ended_at,
        project_id: report.project_id,
        env: report.env,
        status: report.status,
        duration_ms: report.duration_ms,
        fingerprint: report.fingerprint,
        run_dir: report.artifacts_dir,
        regression: report.regression === true ? 1 : 0,
        verify_version: report.verify_version ?? null,
      });
      const runId = Number(runResult.lastInsertRowid);
      for (const check of report.checks) {
        const checkResult = insertCheck.run({
          run_id: runId,
          ts: report.ended_at,
          project_id: report.project_id,
          env: report.env,
          check_id: check.id,
          status: check.status,
          tier: check.tier ?? null,
          duration_ms: check.duration_ms,
        });
        const checkRowId = Number(checkResult.lastInsertRowid);
        for (const issue of check.issues) {
          insertFinding.run({
            check_row_id: checkRowId,
            ts: report.ended_at,
            project_id: report.project_id,
            env: report.env,
            check_id: check.id,
            route: issue.route,
            viewport: issue.viewport ?? null,
            browser: issue.browser ?? null,
            severity: issue.severity,
            message: issue.message,
          });
        }
      }
    });
    tx();
  } catch (e: unknown) {
    // Never fail a run over a history write — but don't swallow silently.
    // Observability matters: missing data should be traceable in logs.
    logger?.warn("fleet.storage.record_failed", {
      error: e instanceof Error ? e.message : String(e),
      db_path: dbPath,
    });
  }
}

export interface TrendPoint {
  ts: string;
  status: "PASS" | "FAIL" | "ERROR";
  duration_ms: number;
}

export interface TrendSummary {
  project_id: string;
  env: string;
  points: TrendPoint[];
}

/**
 * Read per-(project, env) run history since the given ISO timestamp. Powers
 * `verify fleet --trend` and the dashboard sparkline view.
 */
export function readTrend(sinceIso: string, dbPath: string = DEFAULT_DB_PATH): TrendSummary[] {
  try {
    const db = openDb(dbPath);
    const rows = db
      .prepare(
        `SELECT project_id, env, ts, status, duration_ms
         FROM runs
         WHERE ts >= ?
         ORDER BY project_id, env, ts ASC`,
      )
      .all(sinceIso) as Array<{
      project_id: string;
      env: string;
      ts: string;
      status: "PASS" | "FAIL" | "ERROR";
      duration_ms: number;
    }>;
    const byEnv = new Map<string, TrendSummary>();
    for (const r of rows) {
      const key = `${r.project_id}\x00${r.env}`;
      let summary = byEnv.get(key);
      if (summary === undefined) {
        summary = { project_id: r.project_id, env: r.env, points: [] };
        byEnv.set(key, summary);
      }
      summary.points.push({ ts: r.ts, status: r.status, duration_ms: r.duration_ms });
    }
    return Array.from(byEnv.values());
  } catch {
    return [];
  }
}
