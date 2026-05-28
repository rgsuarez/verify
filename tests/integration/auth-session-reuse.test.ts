import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  REACT_MOUNT_ERROR_HTML,
  STANDARD_DASHBOARD_HTML,
  STANDARD_LOGIN_HTML,
  startAuthFixtureServer,
  type AuthFixtureServer,
} from "./helpers/auth-fixture-server.js";
import { spawnCli } from "./helpers/spawn-cli.js";

// auth.persist_session integration: when persist_session is true, the
// orchestrator establishes a session BEFORE the per-route loop and seeds
// storageState into every subsequent route capture. This makes /agreements
// (and any protected route) actually reach its post-login state, where a
// React mount-time TypeError becomes catchable by console-errors at tier P0.
//
// This entire test would PASS without persist_session — verify would only
// see /login on every route. With persist_session it MUST surface as exit 1 /
// FAIL with the TypeError captured.

describe("integration: auth.persist_session enables authenticated route checking", () => {
  let authServer: AuthFixtureServer;
  let fixtureCwd: string;

  beforeAll(async () => {
    authServer = await startAuthFixtureServer({
      loginHtml: STANDARD_LOGIN_HTML,
      redirectAfterLogin: "/dashboard",
      routes: [
        { path: "/", html: STANDARD_DASHBOARD_HTML }, // public
        { path: "/dashboard", html: STANDARD_DASHBOARD_HTML, protected: true },
        { path: "/agreements", html: REACT_MOUNT_ERROR_HTML, protected: true },
      ],
    });
    fixtureCwd = await mkdtemp(join(tmpdir(), "verify-auth-test-"));

    const manifest = {
      version: "1",
      project_id: "auth-fixture",
      envs: {
        prod: {
          base_url: authServer.url,
          // Note: /agreements is intentionally OMITTED from routes[]. The
          // orchestrator should auto-promote it from auth.protected_routes.
          routes: ["/dashboard"],
          auth: {
            type: "cognito",
            login_url: "/login",
            success_selector: "[data-testid=dashboard]",
            email: "${VERIFY_TEST_AUTH_EMAIL}",
            password: "${VERIFY_TEST_AUTH_PASSWORD}",
            protected_routes: ["/dashboard", "/agreements"],
            persist_session: true,
          },
        },
      },
      routes: ["/dashboard"],
      diagnosis: { enabled: false },
      expectations: {
        console_errors: { source_map_resolve: false },
      },
    };
    await writeFile(join(fixtureCwd, ".verify.json"), JSON.stringify(manifest, null, 2), "utf8");
  });

  afterAll(async () => {
    await authServer?.close();
    if (fixtureCwd !== undefined) await rm(fixtureCwd, { recursive: true, force: true });
  });

  it("session persists across routes; /agreements mount TypeError surfaces as P0 FAIL with stack pointing to AgreementCard", async () => {
    const out = await spawnCli({
      cwd: fixtureCwd,
      args: ["run", "--env", "prod", "--checks", "console-errors,auth-flow"],
      timeoutMs: 60_000,
      env: {
        VERIFY_TEST_AUTH_EMAIL: "test@x.test",
        VERIFY_TEST_AUTH_PASSWORD: "p@ssw0rd",
      },
    });

    // Coherence contract: exit 1 ⟺ status FAIL.
    expect(out.exitCode, `stdout:\n${out.stdout}\nstderr:\n${out.stderr}`).toBe(1);
    expect(out.report?.status).toBe("FAIL");

    // routes_checked reflects auto-promotion: 1 declared (/dashboard) +
    // 1 promoted (/agreements; /dashboard already present so dedupe drops it).
    expect(out.report?.summary.routes_checked).toBe(2);

    // auth-flow SKIPped because persist_session=true (orchestrator did the work).
    const authFlow = out.report?.checks.find((c) => c.id === "auth-flow");
    expect(authFlow?.status).toBe("SKIP");

    // console-errors caught the mount-time TypeError on /agreements at P0.
    const consoleErrs = out.report?.checks.find((c) => c.id === "console-errors");
    expect(consoleErrs?.status).toBe("FAIL");
    expect(consoleErrs?.tier).toBe("P0");

    const agreementsIssue = consoleErrs?.issues.find((i) => i.route === "/agreements");
    expect(agreementsIssue, "expected an issue on /agreements after auth bootstrap").toBeDefined();
    expect(agreementsIssue?.stage).toBe("mount");
    expect(agreementsIssue?.message).toContain("'slice'");
    expect(agreementsIssue?.name).toBe("TypeError");
    const fnNames = (agreementsIssue?.stack ?? []).map((f) => f.function ?? "");
    expect(fnNames.join(" ")).toMatch(/AgreementCard|Agreements/);
  });
});

describe("integration: auth bootstrap failure → orchestrator skips protected routes + emits auth-flow ERROR", () => {
  let authServer: AuthFixtureServer;
  let fixtureCwd: string;

  beforeAll(async () => {
    authServer = await startAuthFixtureServer({
      // Login HTML missing form selectors — bootstrap will fail to fill.
      loginHtml: `<!doctype html><html><body><h1>Sorry, login is broken</h1></body></html>`,
      redirectAfterLogin: "/dashboard",
      routes: [
        { path: "/", html: STANDARD_DASHBOARD_HTML },
        { path: "/agreements", html: REACT_MOUNT_ERROR_HTML, protected: true },
      ],
    });
    fixtureCwd = await mkdtemp(join(tmpdir(), "verify-auth-fail-"));
    const manifest = {
      version: "1",
      project_id: "auth-fail-fixture",
      envs: {
        prod: {
          base_url: authServer.url,
          routes: ["/"],
          auth: {
            type: "cognito",
            login_url: "/login",
            success_selector: "[data-testid=dashboard]",
            email: "${VERIFY_TEST_AUTH_EMAIL}",
            password: "${VERIFY_TEST_AUTH_PASSWORD}",
            protected_routes: ["/agreements"],
            persist_session: true,
          },
        },
      },
      routes: ["/"],
      diagnosis: { enabled: false },
      timeouts: { per_route_ms: 30_000, per_check_ms: 30_000 },
    };
    await writeFile(join(fixtureCwd, ".verify.json"), JSON.stringify(manifest, null, 2), "utf8");
  });

  afterAll(async () => {
    await authServer?.close();
    if (fixtureCwd !== undefined) await rm(fixtureCwd, { recursive: true, force: true });
  });

  it("bootstrap failure surfaces as auth-flow ERROR (P0); /agreements is skipped — no misleading PASS", async () => {
    const out = await spawnCli({
      cwd: fixtureCwd,
      args: ["run", "--env", "prod", "--checks", "console-errors,auth-flow"],
      timeoutMs: 90_000,
      env: {
        VERIFY_TEST_AUTH_EMAIL: "test@x.test",
        VERIFY_TEST_AUTH_PASSWORD: "p@ssw0rd",
      },
    });

    // ERROR-status check produces ERROR run status → exit 2 per coherence contract.
    expect(out.report?.status).toBe("ERROR");
    expect(out.exitCode).toBe(2);

    const authFlow = out.report?.checks.find((c) => c.id === "auth-flow");
    expect(authFlow?.status).toBe("ERROR");
    expect(authFlow?.tier).toBe("P0");
    expect(authFlow?.issues[0]?.message).toContain("auth bootstrap failed");

    // /agreements should NOT appear in any check's issues — it was skipped
    // because the bootstrap couldn't establish a session.
    const agreementsIssues = (out.report?.checks ?? [])
      .flatMap((c) => c.issues)
      .filter((i) => i.route === "/agreements");
    expect(agreementsIssues).toEqual([]);
  });
});
