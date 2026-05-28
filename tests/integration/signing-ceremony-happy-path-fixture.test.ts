import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startEsignFixture, type EsignFixtureServer } from "./helpers/esign-fixture-server.js";
import { spawnCli } from "./helpers/spawn-cli.js";

// v0.15.0 — end-to-end CLI integration for signing-ceremony-happy-path.
// Spawns the compiled dist/cli.js against a combined fixture server that
// mocks BOTH the Producer API and the signer-facing UI. Three modes drive
// the three failure-template paths from the spec.
//
// AWS credentials: fake. The fixture's Producer API ignores the
// Authorization header — we provide AWS_ACCESS_KEY_ID=test +
// AWS_SECRET_ACCESS_KEY=test so the SignatureV4 signer can produce a
// signature (which we never verify).

describe("integration: signing-ceremony-happy-path against fixture server", () => {
  let fixture: EsignFixtureServer;
  let cwd: string;

  beforeAll(async () => {
    fixture = await startEsignFixture("good");
    cwd = await mkdtemp(join(tmpdir(), "verify-signing-"));
    const manifest = {
      version: "1",
      project_id: "esign-fixture",
      envs: {
        dev: {
          // The fixture is also used as the "consumer web" (it serves /sign/{token}),
          // so use it as base_url too.
          base_url: fixture.url,
          routes: ["/"],
        },
      },
      routes: ["/"],
      diagnosis: { enabled: false },
      // Bump per-check + per-route timeouts: the skeleton-stuck path waits the
      // full success_selector timeout AND tries every fallback selector. Real
      // consumer runs use the default 90s; tests just match.
      timeouts: { per_check_ms: 90_000, per_route_ms: 120_000 },
      expectations: {
        signing_ceremony_happy_path: {
          enabled: true,
          api_base_url: fixture.url,
          region: "us-east-1",
          document_s3_uri: "s3://verify-fixtures/ceremony-probe.pdf",
          success_selector: "[data-testid='ceremony-success']",
          // Total per-check budget. Internal logic uses min(timeout_ms/3, 30_000)
          // for the API client and totalTimeoutMs/2 for the success_selector wait.
          timeout_ms: 60_000,
        },
      },
    };
    await writeFile(join(cwd, ".verify.json"), JSON.stringify(manifest, null, 2), "utf8");
  });

  afterAll(async () => {
    await fixture?.close();
    if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
  });

  const fakeAwsEnv = {
    AWS_ACCESS_KEY_ID: "AKIATEST0000000000",
    AWS_SECRET_ACCESS_KEY: "testsecretkeydoesntmatter",
    AWS_REGION: "us-east-1",
  };

  it("good mode → exit 0, PASS, /fields precedes /sign, cancel called", async () => {
    fixture.setMode("good");
    const cancelsBefore = fixture.cancelCount();
    const out = await spawnCli({
      cwd,
      args: ["run", "--env", "dev", "--checks", "signing-ceremony-happy-path"],
      timeoutMs: 90_000,
      env: fakeAwsEnv,
    });
    expect(out.exitCode, `stdout:\n${out.stdout}\nstderr:\n${out.stderr}`).toBe(0);
    expect(out.report?.status).toBe("PASS");
    const check = out.report?.checks.find((c) => c.id === "signing-ceremony-happy-path");
    expect(check?.status).toBe("PASS");
    expect(check?.tier).toBe("P0");
    expect(fixture.cancelCount()).toBe(cancelsBefore + 1);
  });

  it("structural-violation mode → exit 1, P0 FAIL, suspected_root_cause = web_layer_missing_savefields_call_before_commitsignature", async () => {
    fixture.setMode("structural-violation");
    const cancelsBefore = fixture.cancelCount();
    const out = await spawnCli({
      cwd,
      args: ["run", "--env", "dev", "--checks", "signing-ceremony-happy-path"],
      timeoutMs: 90_000,
      env: fakeAwsEnv,
    });
    expect(out.exitCode, `stdout:\n${out.stdout}\nstderr:\n${out.stderr}`).toBe(1);
    expect(out.report?.status).toBe("FAIL");
    const check = out.report?.checks.find((c) => c.id === "signing-ceremony-happy-path");
    expect(check?.status).toBe("FAIL");
    const cause = (check?.details as { suspected_root_cause?: string } | undefined)?.suspected_root_cause;
    expect(cause).toBe("web_layer_missing_savefields_call_before_commitsignature");
    // Cleanup MUST run on failure too.
    expect(fixture.cancelCount()).toBe(cancelsBefore + 1);
  });

  it(
    "skeleton-stuck mode → exit 1, P0 FAIL, suspected_root_cause = skeleton_loading_ui_not_hidden_after_hydration",
    async () => {
      fixture.setMode("skeleton-stuck");
      const cancelsBefore = fixture.cancelCount();
      const out = await spawnCli({
        cwd,
        args: ["run", "--env", "dev", "--checks", "signing-ceremony-happy-path"],
        timeoutMs: 120_000,
        env: fakeAwsEnv,
      });
      expect(out.exitCode, `stdout:\n${out.stdout}\nstderr:\n${out.stderr}`).toBe(1);
      expect(out.report?.status).toBe("FAIL");
      const check = out.report?.checks.find((c) => c.id === "signing-ceremony-happy-path");
      expect(check?.status).toBe("FAIL");
      const cause = (check?.details as { suspected_root_cause?: string } | undefined)?.suspected_root_cause;
      expect(cause).toBe("skeleton_loading_ui_not_hidden_after_hydration");
      expect(fixture.cancelCount()).toBe(cancelsBefore + 1);
    },
    { timeout: 130_000 },
  );
});
