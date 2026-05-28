import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * `verify fleet --coverage` — report portfolio adoption status.
 *
 * For each web-surface project in REGISTRY.json, check:
 *   1. Does `.verify.json` exist at the project root?
 *   2. Does `.github/workflows/verify.yml` exist?
 *   3. Has a verify run PASSed in the last `recent_days` (default 7)?
 *
 * Reports coverage percentage = (projects that satisfy all three) / (web-surface candidates).
 */

export interface CoverageOptions {
  registryPath?: string;
  projectsRoot?: string;
  historyDbPath?: string;
  /** Restrict to a single project_id. */
  onlyProject?: string;
  /** Window for "recent PASS" check, in days. Default 7. */
  recentDays?: number;
  /** Injectable `now` for deterministic tests. */
  now?: () => Date;
}

export interface CoverageEntry {
  project_id: string;
  project_path: string;
  live_url: string | null;
  manifest_present: boolean;
  workflow_present: boolean;
  last_pass_iso: string | null;
  recent_pass: boolean;
  /** true iff manifest + workflow + recent_pass all present. */
  adopted: boolean;
}

export interface CoverageReport {
  web_surface_count: number;
  adopted_count: number;
  coverage_pct: number;
  recent_window_days: number;
  entries: CoverageEntry[];
}

export async function runCoverage(opts: CoverageOptions = {}): Promise<CoverageReport> {
  const projectsRoot = opts.projectsRoot ?? join(homedir(), "projects");
  const registryPath = opts.registryPath ?? join(projectsRoot, "registry", "REGISTRY.json");
  const historyDbPath = opts.historyDbPath ?? join(homedir(), ".verify", "history.db");
  const recentDays = opts.recentDays ?? 7;
  const now = opts.now ?? (() => new Date());

  const registry = JSON.parse(await readFile(registryPath, "utf8")) as Registry;
  const candidates: Array<{ app_id: string; project_path: string; live_url: string | null }> = [];

  for (const app of registry.apps) {
    if (opts.onlyProject !== undefined && app.app_id !== opts.onlyProject) continue;
    if (app.local_path === undefined) continue;
    const infra = (app.infrastructure ?? {}) as { live_url?: string; s3_bucket?: string };
    const liveUrl = typeof infra.live_url === "string" ? infra.live_url : null;
    const hasS3 = typeof infra.s3_bucket === "string" && !infra.s3_bucket.startsWith("TBD");

    let isCandidate = liveUrl !== null || hasS3;
    const projectPath = resolve(projectsRoot, app.local_path.replace(/\/$/, ""));
    if (!isCandidate && (app.type === "venture" || app.type === "marketing")) {
      isCandidate = await hasDeployWorkflow(projectPath);
    }
    if (!isCandidate) continue;
    if (!(await pathExists(projectPath))) continue;
    candidates.push({ app_id: app.app_id, project_path: projectPath, live_url: liveUrl });
  }

  // Last-PASS lookup: read history.db if present.
  const lastPass = await readLastPassPerProject(historyDbPath, recentDays, now);

  const entries: CoverageEntry[] = [];
  for (const c of candidates) {
    const manifestPresent = await pathExists(join(c.project_path, ".verify.json"));
    const workflowPresent = await pathExists(join(c.project_path, ".github", "workflows", "verify.yml"));
    const lastPassIso = lastPass.get(c.app_id) ?? null;
    const recentPass = lastPassIso !== null;
    entries.push({
      project_id: c.app_id,
      project_path: c.project_path,
      live_url: c.live_url,
      manifest_present: manifestPresent,
      workflow_present: workflowPresent,
      last_pass_iso: lastPassIso,
      recent_pass: recentPass,
      adopted: manifestPresent && workflowPresent && recentPass,
    });
  }

  const adopted = entries.filter((e) => e.adopted).length;
  return {
    web_surface_count: entries.length,
    adopted_count: adopted,
    coverage_pct: entries.length === 0 ? 0 : Math.round((adopted / entries.length) * 1000) / 10,
    recent_window_days: recentDays,
    entries: entries.sort((a, b) => {
      // Unadopted first (visual prompt), then alphabetical.
      if (a.adopted !== b.adopted) return a.adopted ? 1 : -1;
      return a.project_id.localeCompare(b.project_id);
    }),
  };
}

export function renderCoverageTable(report: CoverageReport): string {
  const lines: string[] = [];
  lines.push(
    `verify coverage — ${report.adopted_count} of ${report.web_surface_count} web-surface projects (${report.coverage_pct}%)` +
      `  ·  recent-PASS window: ${report.recent_window_days}d`,
  );
  lines.push("");
  lines.push(
    [
      "PROJECT".padEnd(28),
      "MANIFEST".padEnd(10),
      "WORKFLOW".padEnd(10),
      `PASS≤${report.recent_window_days}d`.padEnd(10),
      "LAST PASS",
    ].join(" "),
  );
  for (const e of report.entries) {
    lines.push(
      [
        e.project_id.padEnd(28),
        (e.manifest_present ? "✓" : "✗").padEnd(10),
        (e.workflow_present ? "✓" : "✗").padEnd(10),
        (e.recent_pass ? "✓" : "✗").padEnd(10),
        e.last_pass_iso ?? "—",
      ].join(" "),
    );
  }
  lines.push("");
  if (report.coverage_pct < 90) {
    lines.push(
      `! coverage ${report.coverage_pct}% below 90% threshold — run \`verify adopt\` to scaffold remaining projects.`,
    );
  } else {
    lines.push(`✓ coverage ${report.coverage_pct}% ≥ 90% — portfolio is gated.`);
  }
  return lines.join("\n") + "\n";
}

interface Registry {
  apps: Array<{
    app_id: string;
    type?: string;
    local_path?: string;
    infrastructure?: { live_url?: string; s3_bucket?: string } | null;
  }>;
}

async function readLastPassPerProject(
  dbPath: string,
  recentDays: number,
  now: () => Date,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!(await pathExists(dbPath))) return result;
  try {
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(dbPath, { readonly: true });
    const cutoff = new Date(now().getTime() - recentDays * 24 * 3_600 * 1000).toISOString();
    const rows = db
      .prepare(
        `SELECT project_id, MAX(ts) AS last_ts
         FROM runs
         WHERE status = 'PASS' AND ts >= ?
         GROUP BY project_id`,
      )
      .all(cutoff) as Array<{ project_id: string; last_ts: string }>;
    for (const r of rows) {
      result.set(r.project_id, r.last_ts);
    }
    db.close();
  } catch {
    // best-effort — if SQLite fails, coverage falls back to "no recent pass"
  }
  return result;
}

async function hasDeployWorkflow(projectPath: string): Promise<boolean> {
  const workflowsDir = join(projectPath, ".github", "workflows");
  try {
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(workflowsDir);
    return entries.some((f) => /^deploy[-.]/i.test(f) && (f.endsWith(".yml") || f.endsWith(".yaml")));
  } catch {
    return false;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
