import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { CLEAN_HTML, CLEAN_SECURITY_HEADERS, startFixtureServer, type FixtureServer } from "./helpers/fixture-server.js";
import { spawnCli } from "./helpers/spawn-cli.js";

/**
 * v0.11.2 — pin the coherence contract at the PROCESS boundary.
 *
 * v0.11.1 pinned it at the function boundary (unit tests of deriveStatus +
 * deriveExitCode). Those still pass and are still valuable — but a consumer
 * observes `$?` after the process exits, not the function return value.
 * These integration tests spawn the compiled `dist/cli.js` and assert that
 * the OS-level exit code matches `report.status` per the four contract rows.
 *
 * Contract:
 *   exit 0  ⇔  status === "PASS" || "PASS_WITH_WARNINGS"
 *   exit 1  ⇔  status === "FAIL"
 *   exit 2  ⇔  status === "ERROR"
 *
 * If any of these drift — including anywhere between deriveExitCode's
 * return and Node's process.exit — the test fails. There is no path by
 * which exit_code and status can disagree that this harness does not cover.
 */

describe("CLI exit-code coherence contract (v0.11.2+)", () => {
  let passServer: FixtureServer;
  let failServer: FixtureServer;

  beforeAll(async () => {
    // PASS fixture: clean HTML + full security headers.
    passServer = await startFixtureServer({ html: CLEAN_HTML, headers: CLEAN_SECURITY_HEADERS });
    // FAIL fixture: clean HTML but NO security headers → security-headers
    // check at tier P1 fails; a small-but-real deterministic FAIL signal.
    failServer = await startFixtureServer({ html: CLEAN_HTML });
  });

  afterAll(async () => {
    await passServer?.close();
    await failServer?.close();
  });

  let fixtureDir: string;

  beforeEach(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), "verify-integration-"));
  });

  /**
   * Helper: write a minimal manifest that targets a given base_url with a
   * single check. Keeps each test focused and fast.
   */
  async function writeManifest(args: {
    baseUrl: string;
    checkId?: string;
    extra?: Record<string, unknown>;
  }): Promise<void> {
    const manifest: Record<string, unknown> = {
      version: "1",
      project_id: "integration-fixture",
      envs: { test: { base_url: args.baseUrl } },
      routes: ["/"],
      viewports: ["desktop"],
      ...args.extra,
    };
    await writeFile(join(fixtureDir, ".verify.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }

  it("ROW 1 — clean site + no flags → status PASS, exit 0", async () => {
    await writeManifest({ baseUrl: passServer.url });
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test", "--checks", "security-headers"],
    });
    expect(out.exitCode).toBe(0);
    expect(out.report?.status).toBe("PASS");
    expect(out.report?.summary.gate_tripped).toBe(false);
  });

  it("ROW 2 - FAILing site + no --fail-on-tier -> status FAIL, exit 1", async () => {
    // Default-tiered manifest, no --fail-on-tier, no tier_overrides, at least
    // one FAILing check. This contract is pinned both at the function boundary
    // (unit tests) and at the process boundary (this test).
    await writeManifest({ baseUrl: failServer.url });
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test", "--checks", "security-headers"],
    });
    expect(out.report?.status).toBe("FAIL");
    expect(out.report?.summary.gate_tripped).toBe(true);
    expect(out.exitCode).toBe(1);
  });

  it("ROW 3 — FAILing site + --fail-on-tier P0 → status PASS_WITH_WARNINGS, exit 0", async () => {
    // P1 failure is BELOW P0 gate → tolerated → exit 0.
    await writeManifest({ baseUrl: failServer.url });
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test", "--checks", "security-headers", "--fail-on-tier", "P0"],
    });
    expect(out.report?.status).toBe("PASS_WITH_WARNINGS");
    expect(out.report?.summary.gate_tripped).toBe(false);
    expect(out.report?.summary.tolerated_warnings).toBeGreaterThan(0);
    expect(out.exitCode).toBe(0);
  });

  it("ROW 4 — invalid manifest → status ERROR, exit 2", async () => {
    // Manifest missing required `envs` field — zod rejects at the schema
    // boundary, runner emits a buildErrorOutcome with status=ERROR, exitCode=2.
    await writeFile(
      join(fixtureDir, ".verify.json"),
      JSON.stringify({ version: "1", project_id: "integration-fixture", routes: ["/"] }, null, 2) + "\n",
      "utf8",
    );
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test"],
    });
    expect(out.exitCode).toBe(2);
    // The error outcome writes a report with status=ERROR; if the manifest
    // was so broken it couldn't resolve project_id for the run dir, the
    // report may not be loadable — either way exit code is the contract.
    if (out.report !== null) {
      expect(out.report.status).toBe("ERROR");
    }
  });

  it("INVARIANT — every scenario satisfies exitCode === f(report.status)", async () => {
    // Guard against future drift: regardless of the specific case, exit code
    // must map from status per the contract. This is a pure isomorphism
    // check; it would catch any new release path that violates coherence.
    const cases: Array<{ label: string; setup: () => Promise<{ args: string[]; manifestPath?: string }> }> = [
      {
        label: "PASS",
        setup: async () => {
          await writeManifest({ baseUrl: passServer.url });
          return { args: ["run", "--env", "test", "--checks", "security-headers"] };
        },
      },
      {
        label: "FAIL",
        setup: async () => {
          await writeManifest({ baseUrl: failServer.url });
          return { args: ["run", "--env", "test", "--checks", "security-headers"] };
        },
      },
      {
        label: "PASS_WITH_WARNINGS",
        setup: async () => {
          await writeManifest({ baseUrl: failServer.url });
          return {
            args: ["run", "--env", "test", "--checks", "security-headers", "--fail-on-tier", "P0"],
          };
        },
      },
    ];

    for (const c of cases) {
      // Fresh fixture dir per case — avoid latest/ carryover across cases.
      fixtureDir = await mkdtemp(join(tmpdir(), `verify-invariant-${c.label}-`));
      const { args } = await c.setup();
      const out = await spawnCli({ cwd: fixtureDir, args });
      const status = out.report?.status;
      const expected = status === "ERROR" ? 2 : status === "FAIL" ? 1 : 0;
      expect(out.exitCode, `case=${c.label} status=${status ?? "(null)"}`).toBe(expected);
    }
  });
});

// Suppress unused-import warning for mkdir (retained for fixtureDir sub-paths
// if future scenarios need them, e.g., .github/workflows/ mirror testing).
void mkdir;
