import { mkdir, readFile, writeFile, symlink, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { ReportSchema, type Report } from "../schemas.js";

export interface EvidenceLayout {
  root: string;
  screenshots: string;
  traces: string;
  hars: string;
  lighthouse: string;
  diffs: string;
  console: string;
}

/**
 * Per-project, per-env run directory. Layout:
 *
 *     runs/<projectId>/<env>/<ISO-ts>/
 *
 * Env scoping (added 2026-04-27, pre-v0.17.2) prevents cross-env baseline
 * contamination: a `--env prod_marketing` run must compare against the
 * previous prod_marketing run, not the most-recent any-env run that happened
 * to be prod_admin. Diff classifications (NEW/PERSISTING/RESOLVED/REGRESSED)
 * depend on this scoping for correctness.
 */
export function buildRunDirPath(projectRoot: string, projectId: string, env: string, startedAt: Date): string {
  const ts = startedAt.toISOString().replace(/[:.]/g, "-");
  return resolve(projectRoot, "runs", projectId, env, ts);
}

/**
 * Read the most recent report for the given (project, env) tuple, if any.
 * Returns null when no env-scoped baseline exists. Tolerates malformed JSON
 * and schema-rejected payloads by returning null — a missing/corrupt baseline
 * shouldn't crash the run.
 *
 * Critical: lookup is `runs/<projectId>/<env>/latest/report.json`. Any caller
 * that resolves baselines without an env arg will see cross-env false-NEWs.
 */
export async function readPreviousReport(projectRoot: string, projectId: string, env: string): Promise<Report | null> {
  const path = resolve(projectRoot, "runs", projectId, env, "latest", "report.json");
  if (!(await exists(path))) return null;
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
    const parsed = ReportSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function initEvidenceLayout(root: string): Promise<EvidenceLayout> {
  const layout: EvidenceLayout = {
    root,
    screenshots: join(root, "screenshots"),
    traces: join(root, "traces"),
    hars: join(root, "hars"),
    lighthouse: join(root, "lighthouse"),
    diffs: join(root, "visual-diffs"),
    console: join(root, "console"),
  };
  await Promise.all(Object.values(layout).map((p) => mkdir(p, { recursive: true })));
  return layout;
}

export async function writeReport(layout: EvidenceLayout, reportJson: unknown): Promise<string> {
  const path = join(layout.root, "report.json");
  await writeFile(path, JSON.stringify(reportJson, null, 2) + "\n", "utf8");
  return path;
}

export async function updateLatestSymlink(runDir: string): Promise<void> {
  const parent = dirname(runDir);
  const linkPath = join(parent, "latest");
  try {
    await rm(linkPath, { force: true });
  } catch {
    // ignore
  }
  const target = relative(parent, runDir);
  await symlink(target, linkPath, "dir");
}

export function evidenceRelPath(layout: EvidenceLayout, absPath: string): string {
  return relative(layout.root, absPath);
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
