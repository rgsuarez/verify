import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";

import { runCoverage, renderCoverageTable } from "../../src/cli-commands/coverage.js";

function mkRegistry(apps: Array<Record<string, unknown>>): string {
  return JSON.stringify({ registry_version: "2.2.2", apps }, null, 2) + "\n";
}

function seedHistoryDb(dbPath: string, rows: Array<{ project_id: string; env: string; status: string; ts: string }>): void {
  const db = new Database(dbPath);
  db.exec(`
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
  `);
  const ins = db.prepare(
    `INSERT INTO runs (ts, project_id, env, status, duration_ms, fingerprint, run_dir) VALUES (?, ?, ?, ?, 0, '', '')`,
  );
  for (const r of rows) ins.run(r.ts, r.project_id, r.env, r.status);
  db.close();
}

describe("verify fleet --coverage", () => {
  let tempRoot: string;
  let projectsRoot: string;
  let registryPath: string;
  let historyDbPath: string;
  const fixedNow = new Date("2026-04-17T12:00:00.000Z");

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "verify-coverage-"));
    projectsRoot = join(tempRoot, "projects");
    registryPath = join(projectsRoot, "registry", "REGISTRY.json");
    historyDbPath = join(tempRoot, "history.db");
    await mkdir(join(projectsRoot, "registry"), { recursive: true });
  });

  it("reports 0% when no projects have manifest/workflow/recent-pass", async () => {
    await mkdir(join(projectsRoot, "acme"), { recursive: true });
    await writeFile(
      registryPath,
      mkRegistry([{ app_id: "acme", type: "venture", local_path: "acme/", infrastructure: { live_url: "https://acme.test" } }]),
    );
    const report = await runCoverage({
      registryPath,
      projectsRoot,
      historyDbPath,
      now: () => fixedNow,
    });
    expect(report.web_surface_count).toBe(1);
    expect(report.adopted_count).toBe(0);
    expect(report.coverage_pct).toBe(0);
  });

  it("counts a project as adopted only when all three conditions met", async () => {
    // Set up two projects:
    //   acme: manifest + workflow + recent PASS → adopted
    //   beta: manifest only → not adopted
    await mkdir(join(projectsRoot, "acme", ".github", "workflows"), { recursive: true });
    await writeFile(join(projectsRoot, "acme", ".verify.json"), "{}");
    await writeFile(join(projectsRoot, "acme", ".github", "workflows", "verify.yml"), "name: verify\n");
    await mkdir(join(projectsRoot, "beta"), { recursive: true });
    await writeFile(join(projectsRoot, "beta", ".verify.json"), "{}");

    seedHistoryDb(historyDbPath, [
      { project_id: "acme", env: "prod", status: "PASS", ts: "2026-04-16T00:00:00.000Z" }, // 1d ago — recent
    ]);

    await writeFile(
      registryPath,
      mkRegistry([
        { app_id: "acme", type: "venture", local_path: "acme/", infrastructure: { live_url: "https://acme.test" } },
        { app_id: "beta", type: "venture", local_path: "beta/", infrastructure: { live_url: "https://beta.test" } },
      ]),
    );

    const report = await runCoverage({
      registryPath,
      projectsRoot,
      historyDbPath,
      now: () => fixedNow,
    });
    expect(report.web_surface_count).toBe(2);
    expect(report.adopted_count).toBe(1);
    expect(report.coverage_pct).toBe(50);

    const acme = report.entries.find((e) => e.project_id === "acme");
    const beta = report.entries.find((e) => e.project_id === "beta");
    expect(acme?.adopted).toBe(true);
    expect(acme?.recent_pass).toBe(true);
    expect(beta?.adopted).toBe(false);
    expect(beta?.manifest_present).toBe(true);
    expect(beta?.workflow_present).toBe(false);
  });

  it("ignores PASSes older than the recent window (default 7d)", async () => {
    await mkdir(join(projectsRoot, "acme", ".github", "workflows"), { recursive: true });
    await writeFile(join(projectsRoot, "acme", ".verify.json"), "{}");
    await writeFile(join(projectsRoot, "acme", ".github", "workflows", "verify.yml"), "name: verify\n");
    seedHistoryDb(historyDbPath, [
      { project_id: "acme", env: "prod", status: "PASS", ts: "2026-03-01T00:00:00.000Z" }, // 47d ago
    ]);

    await writeFile(
      registryPath,
      mkRegistry([
        { app_id: "acme", type: "venture", local_path: "acme/", infrastructure: { live_url: "https://acme.test" } },
      ]),
    );

    const report = await runCoverage({ registryPath, projectsRoot, historyDbPath, now: () => fixedNow });
    const acme = report.entries.find((e) => e.project_id === "acme");
    expect(acme?.recent_pass).toBe(false);
    expect(acme?.adopted).toBe(false);
  });

  it("respects the recentDays override", async () => {
    await mkdir(join(projectsRoot, "acme", ".github", "workflows"), { recursive: true });
    await writeFile(join(projectsRoot, "acme", ".verify.json"), "{}");
    await writeFile(join(projectsRoot, "acme", ".github", "workflows", "verify.yml"), "name: verify\n");
    seedHistoryDb(historyDbPath, [
      { project_id: "acme", env: "prod", status: "PASS", ts: "2026-03-01T00:00:00.000Z" }, // 47d ago
    ]);
    await writeFile(
      registryPath,
      mkRegistry([
        { app_id: "acme", type: "venture", local_path: "acme/", infrastructure: { live_url: "https://acme.test" } },
      ]),
    );

    const report = await runCoverage({ registryPath, projectsRoot, historyDbPath, recentDays: 60, now: () => fixedNow });
    expect(report.entries[0]?.adopted).toBe(true);
    expect(report.entries[0]?.recent_pass).toBe(true);
  });

  it("renderCoverageTable shows fail-threshold warning under 90%", async () => {
    await mkdir(join(projectsRoot, "acme"), { recursive: true });
    await writeFile(
      registryPath,
      mkRegistry([{ app_id: "acme", type: "venture", local_path: "acme/", infrastructure: { live_url: "https://acme.test" } }]),
    );
    const report = await runCoverage({ registryPath, projectsRoot, historyDbPath, now: () => fixedNow });
    const rendered = renderCoverageTable(report);
    expect(rendered).toMatch(/0%/);
    expect(rendered).toMatch(/below 90% threshold/);
    expect(rendered).toMatch(/run `verify adopt`/);
  });

  it("--project restricts to single app", async () => {
    await mkdir(join(projectsRoot, "a"), { recursive: true });
    await mkdir(join(projectsRoot, "b"), { recursive: true });
    await writeFile(
      registryPath,
      mkRegistry([
        { app_id: "a", type: "venture", local_path: "a/", infrastructure: { live_url: "https://a.test" } },
        { app_id: "b", type: "venture", local_path: "b/", infrastructure: { live_url: "https://b.test" } },
      ]),
    );
    const report = await runCoverage({ registryPath, projectsRoot, historyDbPath, onlyProject: "b", now: () => fixedNow });
    expect(report.entries.map((e) => e.project_id)).toEqual(["b"]);
  });

  it("gracefully handles missing history.db (returns 'no recent pass' for all)", async () => {
    await mkdir(join(projectsRoot, "acme", ".github", "workflows"), { recursive: true });
    await writeFile(join(projectsRoot, "acme", ".verify.json"), "{}");
    await writeFile(join(projectsRoot, "acme", ".github", "workflows", "verify.yml"), "name: verify\n");
    // No history db created.
    await writeFile(
      registryPath,
      mkRegistry([{ app_id: "acme", type: "venture", local_path: "acme/", infrastructure: { live_url: "https://acme.test" } }]),
    );
    const report = await runCoverage({ registryPath, projectsRoot, historyDbPath, now: () => fixedNow });
    expect(report.entries[0]?.recent_pass).toBe(false);
    expect(report.entries[0]?.adopted).toBe(false);
  });
});
