import { mkdtemp, mkdir, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDoctor, renderDoctorReport } from "../../src/cli-commands/doctor.js";

describe("verify doctor", () => {
  let tempDir: string;
  let verifyStateDir: string;
  let playwrightCacheDir: string;
  let claudeCredsPath: string;
  let claudeBinaryPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "verify-doctor-"));
    verifyStateDir = join(tempDir, "state");
    playwrightCacheDir = join(tempDir, "pw-cache");
    claudeCredsPath = join(tempDir, "claude-creds.json");
    claudeBinaryPath = join(tempDir, "fake-claude");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes every check when the environment is fully healthy", async () => {
    await mkdir(verifyStateDir, { recursive: true });
    await mkdir(playwrightCacheDir, { recursive: true });
    await mkdir(join(playwrightCacheDir, "chromium-1234"), { recursive: true });
    await writeFile(claudeCredsPath, "{}", "utf8");
    await writeFile(claudeBinaryPath, "#!/bin/sh\necho 'Claude 2.1.110'\n", "utf8");
    await chmod(claudeBinaryPath, 0o755);

    const report = await runDoctor({
      version: "0.1.0",
      projectRoot: tempDir,
      verifyStateDir,
      playwrightCacheDir,
      claudeCredentialsPath: claudeCredsPath,
      claudeBinaryPath,
      runBinary: async () => ({ code: 0, stdout: "Claude Code 2.1.110\n", stderr: "" }),
    });

    expect(report.overall).toBe("ok");
    expect(report.checks.find((c) => c.id === "node-version")?.status).toBe("ok");
    expect(report.checks.find((c) => c.id === "verify-state-dir")?.status).toBe("ok");
    expect(report.checks.find((c) => c.id === "playwright-chromium")?.status).toBe("ok");
    expect(report.checks.find((c) => c.id === "claude-credentials")?.status).toBe("ok");
    expect(report.checks.find((c) => c.id === "claude-binary")?.status).toBe("ok");
  });

  it("flags Playwright Chromium missing as a BLOCKING error", async () => {
    await mkdir(verifyStateDir, { recursive: true });
    await mkdir(playwrightCacheDir, { recursive: true }); // empty — no chromium subdirs
    const report = await runDoctor({
      version: "0.1.0",
      projectRoot: tempDir,
      verifyStateDir,
      playwrightCacheDir,
      claudeCredentialsPath: claudeCredsPath,
      claudeBinaryPath,
      runBinary: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(report.overall).toBe("error");
    expect(report.checks.find((c) => c.id === "playwright-chromium")?.status).toBe("error");
  });

  it("warns when Claude credentials are absent", async () => {
    await mkdir(verifyStateDir, { recursive: true });
    await mkdir(playwrightCacheDir, { recursive: true });
    await mkdir(join(playwrightCacheDir, "chromium-0"), { recursive: true });
    // claudeCredsPath is NOT created
    await writeFile(claudeBinaryPath, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(claudeBinaryPath, 0o755);

    const report = await runDoctor({
      version: "0.1.0",
      projectRoot: tempDir,
      verifyStateDir,
      playwrightCacheDir,
      claudeCredentialsPath: claudeCredsPath, // absent path
      claudeBinaryPath,
      runBinary: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(report.checks.find((c) => c.id === "claude-credentials")?.status).toBe("warn");
  });

  it("renderDoctorReport produces human-readable output with glyphs + fixes", async () => {
    await mkdir(verifyStateDir, { recursive: true });
    // Intentionally leave playwright missing to trigger error+fix.
    const report = await runDoctor({
      version: "0.1.0",
      projectRoot: tempDir,
      verifyStateDir,
      playwrightCacheDir: join(tempDir, "nonexistent"),
      claudeCredentialsPath: join(tempDir, "nope"),
      claudeBinaryPath: join(tempDir, "nope"),
      runBinary: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    const rendered = renderDoctorReport(report);
    expect(rendered).toMatch(/verify doctor/);
    expect(rendered).toMatch(/playwright-chromium/);
    expect(rendered).toMatch(/fix:.*Install/);
    expect(rendered).toMatch(/overall: ERROR/);
  });

  it("info-level check: .verify.json absent is INFO, not WARN", async () => {
    await mkdir(verifyStateDir, { recursive: true });
    await mkdir(playwrightCacheDir, { recursive: true });
    await mkdir(join(playwrightCacheDir, "chromium-0"), { recursive: true });
    // No .verify.json in tempDir
    const report = await runDoctor({
      version: "0.1.0",
      projectRoot: tempDir,
      verifyStateDir,
      playwrightCacheDir,
      claudeCredentialsPath: claudeCredsPath,
      claudeBinaryPath,
      runBinary: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(report.checks.find((c) => c.id === "manifest")?.status).toBe("info");
  });
});
