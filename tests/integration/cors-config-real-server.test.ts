import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  CLEAN_HTML,
  CLEAN_SECURITY_HEADERS,
  startFixtureServer,
  type FixtureServer,
} from "./helpers/fixture-server.js";
import { spawnCli } from "./helpers/spawn-cli.js";

/**
 * cors-config integration: 2-server topology (web + api) on different ports
 * (different ports = different origins per fetch.spec.whatwg.org §3). Drives
 * the full CLI (compiled dist/cli.js) → Playwright Chromium → corsConfig
 * check → exit code. Three scenarios pinning the contract:
 *
 *   - clean      — Probe A passes, Probe B rejected, Probe C ok → exit 0
 *   - broken     — Probe A FAILs (no ACAO; the shiftscheduler bug)  → exit 1
 *   - reflective — Probe B catches Origin reflection bypass         → exit 1
 */

describe("cors-config — real-server integration", () => {
  let webPass!: FixtureServer;
  let apiBroken!: FixtureServer;
  let apiReflective!: FixtureServer;

  beforeAll(async () => {
    // Web server: clean HTML + security headers (so security-headers doesn't
    // false-FAIL the run). The web URL is also the Origin header value.
    webPass = await startFixtureServer({ html: CLEAN_HTML, headers: CLEAN_SECURITY_HEADERS });
    // API servers (different ports → different origins from web). All emit
    // only OPTIONS responses; we run cors-config in isolation via
    // --checks cors-config so other checks don't probe these servers. The
    // "clean" scenario opens its own server inside ROW 1 since it needs to
    // bake webPass.url into allowed_origin.
    apiBroken = await startFixtureServer({ html: CLEAN_HTML, corsConfig: { mode: "broken" } });
    apiReflective = await startFixtureServer({ html: CLEAN_HTML, corsConfig: { mode: "reflective" } });
  }, 30_000);

  afterAll(async () => {
    await webPass?.close();
    await apiBroken?.close();
    await apiReflective?.close();
  });

  let fixtureDir: string;

  beforeEach(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), "verify-cors-integration-"));
  });

  async function writeManifest(args: {
    baseUrl: string;
    apiBaseUrl: string;
    extra?: Record<string, unknown>;
  }): Promise<void> {
    const manifest: Record<string, unknown> = {
      version: "1",
      project_id: "cors-fixture",
      envs: { test: { base_url: args.baseUrl } },
      routes: ["/"],
      viewports: ["desktop"],
      api: {
        contracts: [
          {
            spec_url: "https://example.invalid/openapi.json", // never fetched — base_url overrides
            base_url: args.apiBaseUrl,
            probes: [{ method: "POST", path: "/v1/auth/login" }],
          },
        ],
      },
      // Disable browser probe in CI integration tests — page.evaluate() requires
      // the API URL to actually respond to fetch() in a real browser sandbox,
      // which is fragile across runners. Probes A + B are the load-bearing
      // signals; C is unit-tested separately.
      expectations: { cors: { skip_browser_probe: true } },
      ...args.extra,
    };
    await writeFile(join(fixtureDir, ".verify.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }

  it("ROW 1 — clean CORS config → exit 0, status PASS", async () => {
    // Re-create apiClean with the real web origin baked in as the allowed origin.
    const cleanWithOrigin = await startFixtureServer({
      html: CLEAN_HTML,
      corsConfig: { mode: "clean", allowed_origin: webPass.url },
    });
    try {
      await writeManifest({ baseUrl: webPass.url, apiBaseUrl: cleanWithOrigin.url });
      const out = await spawnCli({
        cwd: fixtureDir,
        args: ["run", "--env", "test", "--checks", "cors-config"],
      });
      expect(out.exitCode).toBe(0);
      expect(out.report?.status).toBe("PASS");
    } finally {
      await cleanWithOrigin.close();
    }
  }, 60_000);

  it("ROW 2 — broken CORS (no ACAO) → exit 1, status FAIL (the shiftscheduler bug)", async () => {
    await writeManifest({ baseUrl: webPass.url, apiBaseUrl: apiBroken.url });
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test", "--checks", "cors-config"],
    });
    expect(out.exitCode).toBe(1);
    expect(out.report?.status).toBe("FAIL");
    const corsCheck = out.report?.checks.find((c) => c.id === "cors-config");
    expect(corsCheck?.status).toBe("FAIL");
    expect(corsCheck?.issues.some((i) => i.message.includes("no CORS middleware"))).toBe(true);
  }, 60_000);

  it("ROW 3 — reflective CORS (Origin header reflection bypass) → exit 1, status FAIL", async () => {
    await writeManifest({ baseUrl: webPass.url, apiBaseUrl: apiReflective.url });
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test", "--checks", "cors-config"],
    });
    expect(out.exitCode).toBe(1);
    expect(out.report?.status).toBe("FAIL");
    const corsCheck = out.report?.checks.find((c) => c.id === "cors-config");
    expect(corsCheck?.issues.some((i) => i.message.includes("reflects arbitrary"))).toBe(true);
  }, 60_000);

});
