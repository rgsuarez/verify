import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Report } from "../../../src/schemas.js";

const __here = dirname(fileURLToPath(import.meta.url));

/**
 * Spawn the compiled CLI (dist/cli.js) in a given working directory with
 * arguments, capture stdout/stderr/exit code, and — if the run produced a
 * report — load and return the parsed `report.json`.
 *
 * This is the v0.11.2 integration boundary: we want to assert the OS-level
 * process exit code matches `report.status` per the coherence contract. Unit
 * tests of `deriveExitCode` / `deriveStatus` alone cannot pin that boundary
 * because they don't exercise main() → process.exit(). This helper does.
 *
 * Usage:
 *
 * ```ts
 * const out = await spawnCli({
 *   cwd: fixtureDir,
 *   args: ["run", "--env", "test"],
 * });
 * expect(out.exitCode).toBe(1);
 * expect(out.report?.status).toBe("FAIL");
 * ```
 */
export interface SpawnCliOptions {
  cwd: string;
  args: string[];
  /** Per-invocation timeout; defaults to 45s (room for Playwright boot). */
  timeoutMs?: number;
  /** Extra env vars to merge into the child process. */
  env?: Record<string, string>;
}

export interface SpawnCliResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** The loaded runs/<project>/latest/report.json, if one was written. */
  report: Report | null;
  /** Absolute path to the latest run dir, if present. */
  runDir: string | null;
}

const REPO_ROOT = resolve(__here, "..", "..", "..");
const CLI_PATH = resolve(REPO_ROOT, "dist", "cli.js");

export function spawnCli(opts: SpawnCliOptions): Promise<SpawnCliResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timeoutMs = opts.timeoutMs ?? 45_000;
    const env = { ...process.env, ...opts.env };

    const proc = spawn("node", [CLI_PATH, ...opts.args], {
      cwd: opts.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const killTimer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);

    proc.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    proc.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));

    proc.on("error", (err) => {
      clearTimeout(killTimer);
      rejectPromise(err);
    });

    proc.on("close", (code, signal) => {
      clearTimeout(killTimer);
      if (timedOut) {
        rejectPromise(new Error(`CLI timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        return;
      }
      // Try to load the latest report.json from the cwd. We don't know the
      // project_id without parsing the manifest, so we scan runs/ for a
      // single subdir (fixtures use exactly one project per test).
      loadLatestReport(opts.cwd).then(
        ({ report, runDir }) => {
          resolvePromise({ exitCode: code, signal, stdout, stderr, report, runDir });
        },
        (err: unknown) => rejectPromise(err instanceof Error ? err : new Error(String(err))),
      );
    });
  });
}

async function loadLatestReport(cwd: string): Promise<{ report: Report | null; runDir: string | null }> {
  // Layout (env-scoped, post-2026-04-27):
  //   runs/<projectId>/<env>/<ts>/report.json
  //   runs/<projectId>/<env>/latest -> ../<ts>/
  // Fixtures use exactly one project + (typically) one env per spawnCli call,
  // so we descend two levels and pick the first dir at each tier.
  const runsDir = join(cwd, "runs");
  try {
    const { readdir, stat } = await import("node:fs/promises");
    const projects = await readdir(runsDir).catch(() => [] as string[]);
    if (projects.length === 0) return { report: null, runDir: null };
    const projectDir = join(runsDir, projects[0]!);
    const envs = await readdir(projectDir).catch(() => [] as string[]);
    if (envs.length === 0) return { report: null, runDir: null };
    const envDir = join(projectDir, envs[0]!);
    const latestLink = join(envDir, "latest");
    const latestStat = await stat(latestLink).catch(() => null);
    if (latestStat === null) return { report: null, runDir: null };
    const reportPath = join(latestLink, "report.json");
    const raw = await readFile(reportPath, "utf8");
    return { report: JSON.parse(raw) as Report, runDir: latestLink };
  } catch {
    return { report: null, runDir: null };
  }
}
