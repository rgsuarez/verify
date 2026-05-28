import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startCorsPreflightFixture,
  type CorsPreflightFixtureServer,
} from "./helpers/cors-preflight-fixture.js";
import { spawnCli } from "./helpers/spawn-cli.js";

// v0.14.1 — end-to-end CLI integration for cors-preflight.
// Spawns the compiled dist/cli.js against a local fixture server in two
// modes: any-method-405 (the eleet-esign footgun → exit 1, status FAIL,
// suspected_root_cause=http_method_any_captures_options) and good (PASS, exit 0).

describe("integration: cors-preflight against fixture server", () => {
  let fixture: CorsPreflightFixtureServer;
  let cwd: string;

  beforeAll(async () => {
    fixture = await startCorsPreflightFixture("any-method-405");
    cwd = await mkdtemp(join(tmpdir(), "verify-cors-preflight-"));
    const manifest = {
      version: "1",
      project_id: "cors-preflight-fixture",
      envs: {
        prod: {
          base_url: "http://127.0.0.1:1", // unused for this check; required by schema
          api_base_url: fixture.url,
          routes: ["/"],
        },
      },
      routes: ["/"],
      // Disable everything except the check we're testing — keep test runtime tight.
      diagnosis: { enabled: false },
      expectations: {
        cors_preflight: {
          probes: [
            {
              name: "signer-create",
              web_origin: "{env.base_url}",
              api_url: "{env.api_base_url}/v1/signer/create",
              method: "POST",
              headers: ["authorization", "content-type"],
              expect: {
                access_control_allow_methods_contains: ["POST"],
                access_control_allow_headers_contains: ["authorization"],
              },
            },
          ],
        },
      },
    };
    await writeFile(join(cwd, ".verify.json"), JSON.stringify(manifest, null, 2), "utf8");
  });

  afterAll(async () => {
    await fixture?.close();
    if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
  });

  it("any-method-405 mode → exit 1, P1 FAIL, suspected_root_cause=http_method_any_captures_options", async () => {
    fixture.setMode("any-method-405");
    const out = await spawnCli({
      cwd,
      args: ["run", "--env", "prod", "--checks", "cors-preflight"],
      timeoutMs: 60_000,
    });
    expect(out.exitCode, `stdout:\n${out.stdout}\nstderr:\n${out.stderr}`).toBe(1);
    expect(out.report?.status).toBe("FAIL");
    const cors = out.report?.checks.find((c) => c.id === "cors-preflight");
    expect(cors?.status).toBe("FAIL");
    expect(cors?.tier).toBe("P1");
    expect((cors?.details as { suspected_root_cause: string } | undefined)?.suspected_root_cause).toBe(
      "http_method_any_captures_options",
    );
    expect(cors?.issues[0]?.message).toContain("HttpMethod.ANY");
  });

  it("flip to good mode → exit 0, PASS", async () => {
    fixture.setMode("good");
    const out = await spawnCli({
      cwd,
      args: ["run", "--env", "prod", "--checks", "cors-preflight"],
      timeoutMs: 60_000,
    });
    expect(out.exitCode, `stdout:\n${out.stdout}\nstderr:\n${out.stderr}`).toBe(0);
    expect(out.report?.status).toBe("PASS");
    const cors = out.report?.checks.find((c) => c.id === "cors-preflight");
    expect(cors?.status).toBe("PASS");
    expect(cors?.issues).toEqual([]);
  });
});
