import { access, stat, writeFile, unlink } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";

import { expanduser } from "../util/expanduser.js";

/**
 * `verify doctor` — diagnose local verify setup.
 *
 * Pure checks (no writes except a single tmp-write + unlink to confirm the
 * ~/.verify/ directory is writable). Returns a structured report that the
 * CLI renders as human-readable output.
 *
 * Exit codes:
 *   0 — all checks pass
 *   1 — one or more WARNs (non-blocking: e.g., Claude creds absent)
 *   2 — one or more ERRORs (blocking: e.g., Node < 20, Playwright missing)
 */

export type DoctorStatus = "ok" | "warn" | "error" | "info";

export interface DoctorCheckResult {
  id: string;
  status: DoctorStatus;
  summary: string;
  /** Optional actionable remediation. */
  fix?: string;
  /** Optional detail (printed in verbose mode). */
  detail?: string;
}

export interface DoctorReport {
  version: string;
  runner: { os: string; platform: NodeJS.Platform };
  checks: DoctorCheckResult[];
  overall: DoctorStatus;
}

export interface DoctorOptions {
  /** Project root to probe (defaults to process.cwd()). Used for manifest presence check. */
  projectRoot?: string;
  /** Override the Claude credentials path. */
  claudeCredentialsPath?: string;
  /** Override the `claude` binary path. */
  claudeBinaryPath?: string;
  /** Override the verify state directory (defaults to ~/.verify). */
  verifyStateDir?: string;
  /** Override the Playwright browsers cache dir. */
  playwrightCacheDir?: string;
  /** Package version to report in the header. */
  version?: string;
  /** Optional subprocess runner (tests can stub Playwright probe). */
  runBinary?: (
    cmd: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheckResult[] = [];
  const claudeCredsPath = opts.claudeCredentialsPath ?? expanduser("~/.claude/.credentials.json");
  const claudeBinary = opts.claudeBinaryPath ?? "/opt/homebrew/bin/claude";
  const verifyStateDir = opts.verifyStateDir ?? expanduser("~/.verify");
  const playwrightCache =
    opts.playwrightCacheDir ??
    expanduser(
      platform() === "darwin"
        ? "~/Library/Caches/ms-playwright"
        : platform() === "linux"
          ? "~/.cache/ms-playwright"
          : "~/.cache/ms-playwright",
    );
  const projectRoot = opts.projectRoot ?? process.cwd();
  const runBinary = opts.runBinary ?? defaultRunBinary;

  // 1. Node version — BLOCKING.
  checks.push(checkNodeVersion(process.versions.node));

  // 2. ~/.verify/ directory writable — BLOCKING.
  checks.push(await checkVerifyStateDirWritable(verifyStateDir));

  // 3. Playwright Chromium installed — BLOCKING for any real run.
  checks.push(await checkPlaywrightBrowsers(playwrightCache));

  // 4. Claude credentials present — WARN (AI diagnosis is opt-in).
  checks.push(await checkClaudeCredentials(claudeCredsPath));

  // 5. Claude binary on PATH / at expected location — WARN.
  checks.push(await checkClaudeBinary(claudeBinary, runBinary));

  // 6. .verify.json present in cwd — INFO only.
  checks.push(await checkManifestPresent(projectRoot));

  // 7. Runner OS — INFO.
  checks.push(checkRunnerOs());

  const overall = aggregateStatus(checks);
  return {
    version: opts.version ?? "unknown",
    runner: { os: platform(), platform: platform() },
    checks,
    overall,
  };
}

export function renderDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`verify doctor — version ${report.version} · runner: ${report.runner.os}`);
  lines.push("");
  for (const c of report.checks) {
    const glyph = c.status === "ok" ? "✓" : c.status === "warn" ? "!" : c.status === "info" ? "·" : "✗";
    lines.push(`${glyph} ${c.id.padEnd(28)} ${c.summary}`);
    if (c.status !== "ok" && c.fix !== undefined) {
      lines.push(`    fix: ${c.fix}`);
    }
  }
  lines.push("");
  const counts = tallyStatus(report.checks);
  lines.push(
    `${counts.ok} ok · ${counts.info} info · ${counts.warn} warn · ${counts.error} error — overall: ${report.overall.toUpperCase()}`,
  );
  if (report.overall === "error") {
    lines.push("");
    lines.push("One or more blocking errors. verify runs may fail until these are resolved.");
  } else if (report.overall === "warn") {
    lines.push("");
    lines.push("verify should work, but some optional features (e.g., AI diagnosis) are unavailable.");
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

function checkNodeVersion(version: string): DoctorCheckResult {
  const major = Number.parseInt(version.split(".")[0]!.replace(/^v/, ""), 10);
  if (Number.isNaN(major)) {
    return {
      id: "node-version",
      status: "error",
      summary: `could not parse Node version (got: ${version})`,
    };
  }
  if (major < 20) {
    return {
      id: "node-version",
      status: "error",
      summary: `Node ${version} — verify requires Node ≥ 20 (built-in fetch, fs/promises, etc.)`,
      fix: "Upgrade Node: `nvm install 20 && nvm use 20` (or update your system Node).",
    };
  }
  return { id: "node-version", status: "ok", summary: `Node ${version}` };
}

async function checkVerifyStateDirWritable(dir: string): Promise<DoctorCheckResult> {
  try {
    await access(dir, fsConstants.F_OK).catch(async () => {
      // Try to create — not a failure yet.
      const { mkdir } = await import("node:fs/promises");
      await mkdir(dir, { recursive: true });
    });
    // Touch-and-delete to confirm write perms.
    const probe = join(dir, `.doctor-probe-${Date.now()}`);
    await writeFile(probe, "ok");
    await unlink(probe);
    return { id: "verify-state-dir", status: "ok", summary: `${dir} writable` };
  } catch (e: unknown) {
    return {
      id: "verify-state-dir",
      status: "error",
      summary: `${dir} not writable: ${e instanceof Error ? e.message : String(e)}`,
      fix: `Fix permissions on ${dir}. verify stores event logs + SQLite history here.`,
    };
  }
}

async function checkPlaywrightBrowsers(cacheDir: string): Promise<DoctorCheckResult> {
  try {
    const entries = await (await import("node:fs/promises")).readdir(cacheDir).catch(() => [] as string[]);
    const chromiumLike = entries.find((e) => e.startsWith("chromium") || e.includes("chrome-headless"));
    if (chromiumLike === undefined) {
      return {
        id: "playwright-chromium",
        status: "error",
        summary: `no Chromium under ${cacheDir}`,
        fix: "Install: `npx playwright install chromium` (add `--with-deps` on Linux CI runners).",
      };
    }
    return {
      id: "playwright-chromium",
      status: "ok",
      summary: `Chromium present (${chromiumLike})`,
    };
  } catch (e: unknown) {
    return {
      id: "playwright-chromium",
      status: "error",
      summary: `could not probe Playwright cache (${cacheDir}): ${e instanceof Error ? e.message : String(e)}`,
      fix: "Install: `npx playwright install chromium`.",
    };
  }
}

async function checkClaudeCredentials(path: string): Promise<DoctorCheckResult> {
  try {
    await access(path, fsConstants.R_OK);
    return { id: "claude-credentials", status: "ok", summary: `${path} present` };
  } catch {
    return {
      id: "claude-credentials",
      status: "warn",
      summary: `${path} not found — AI diagnosis will fall back to ANTHROPIC_API_KEY or disable`,
      fix: "Run `claude login` to populate Max OAuth credentials, or set ANTHROPIC_API_KEY.",
    };
  }
}

async function checkClaudeBinary(
  path: string,
  runBinary: (
    cmd: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<{ code: number; stdout: string; stderr: string }>,
): Promise<DoctorCheckResult> {
  try {
    await access(path, fsConstants.X_OK);
  } catch {
    return {
      id: "claude-binary",
      status: "warn",
      summary: `${path} not executable — AI diagnosis disabled`,
      fix: "Install Claude Code CLI: `npm install -g @anthropic-ai/claude-code`.",
    };
  }
  try {
    const result = await runBinary(path, ["--version"], 5000);
    if (result.code === 0) {
      const version = result.stdout.trim().split("\n")[0] ?? "unknown";
      return { id: "claude-binary", status: "ok", summary: `${path} → ${version}` };
    }
    return {
      id: "claude-binary",
      status: "warn",
      summary: `${path} exited ${result.code}: ${result.stderr.slice(0, 80)}`,
    };
  } catch (e: unknown) {
    return {
      id: "claude-binary",
      status: "warn",
      summary: `could not execute ${path}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

async function checkManifestPresent(projectRoot: string): Promise<DoctorCheckResult> {
  const manifestPath = resolve(projectRoot, ".verify.json");
  try {
    const s = await stat(manifestPath);
    if (s.isFile()) {
      return { id: "manifest", status: "ok", summary: `${manifestPath} present` };
    }
    return { id: "manifest", status: "info", summary: `${manifestPath} exists but is not a file` };
  } catch {
    return {
      id: "manifest",
      status: "info",
      summary: `no .verify.json in ${projectRoot}`,
      fix: "Not an error: doctor runs from anywhere. Run `verify init` in a consumer project root.",
    };
  }
}

function checkRunnerOs(): DoctorCheckResult {
  const os = platform();
  const supported = os === "darwin" || os === "linux";
  return {
    id: "runner-os",
    status: supported ? "info" : "warn",
    summary: supported ? `${os} (supported)` : `${os} (untested — verify supports darwin and linux)`,
    ...(supported
      ? {}
      : { fix: "Verify's SOUL v0.2.0 supports macOS and Linux. Windows not tested; proceed at your own risk." }),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function aggregateStatus(checks: DoctorCheckResult[]): DoctorStatus {
  if (checks.some((c) => c.status === "error")) return "error";
  if (checks.some((c) => c.status === "warn")) return "warn";
  return "ok";
}

function tallyStatus(checks: DoctorCheckResult[]): { ok: number; info: number; warn: number; error: number } {
  const counts = { ok: 0, info: 0, warn: 0, error: 0 };
  for (const c of checks) counts[c.status] += 1;
  return counts;
}

function defaultRunBinary(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveProm, rejectProm) => {
    const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      rejectProm(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    proc.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    proc.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    proc.on("error", (e) => {
      clearTimeout(timer);
      rejectProm(e);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolveProm({ code: code ?? -1, stdout, stderr });
    });
  });
}

void homedir; // silence "unused" if imported for future convenience
void dirname; // ditto
