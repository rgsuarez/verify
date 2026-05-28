import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CLEAN_HTML, CLEAN_SECURITY_HEADERS, startFixtureServer, type FixtureServer } from "./helpers/fixture-server.js";
import { spawnCli } from "./helpers/spawn-cli.js";

/**
 * Zero-config smoke mode contract.
 *
 * `verify run <url>` MUST synthesize an in-memory manifest pointing at the
 * given URL and execute the universal-check set without requiring a
 * `.verify.json` on disk. The README, CHANGELOG, and ROADMAP all advertise
 * this; the contract is therefore load-bearing for first-touch UX.
 */

describe("zero-config: verify run <url>", () => {
  let server: FixtureServer;

  beforeAll(async () => {
    server = await startFixtureServer({ html: CLEAN_HTML, headers: CLEAN_SECURITY_HEADERS });
  });

  afterAll(async () => {
    await server?.close();
  });

  it("synthesizes a manifest in-memory and dry-runs successfully when passed an http(s) URL", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "verify-zero-config-"));

    const out = await spawnCli({
      cwd,
      args: ["run", server.url, "--dry-run"],
      timeoutMs: 15_000,
    });

    expect(out.stderr, `stderr was: ${out.stderr}`).not.toMatch(/manifest not found/);
    expect(out.stdout).toMatch(/zero-config: synthesized manifest/);
    expect(out.exitCode).toBe(0);
  });

  it("does not require a .verify.json in cwd when a URL is given", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "verify-zero-config-"));
    const before = await readdir(cwd);
    expect(before).not.toContain(".verify.json");

    const out = await spawnCli({
      cwd,
      args: ["run", server.url, "--dry-run"],
      timeoutMs: 15_000,
    });

    expect(out.exitCode).toBe(0);
    const after = await readdir(cwd);
    expect(after).not.toContain(".verify.json");
  });

  it("rejects with exit 2 when no manifest and no URL are given", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "verify-zero-config-"));
    const out = await spawnCli({
      cwd,
      args: ["run"],
      timeoutMs: 10_000,
    });
    expect(out.exitCode).toBe(2);
    expect(out.stderr).toMatch(/manifest not found/);
  });

  it("synthesized manifest declares the URL as base_url and uses default routes/viewports", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "verify-zero-config-"));
    const out = await spawnCli({
      cwd,
      args: ["run", server.url, "--dry-run"],
      timeoutMs: 15_000,
    });
    expect(out.exitCode).toBe(0);
    const match = out.stdout.match(/synthesized manifest at (\S+)/);
    expect(match, `stdout was: ${out.stdout}`).not.toBeNull();
    const path = match![1]!;
    const raw = JSON.parse(await readFile(path, "utf8")) as {
      version: string;
      project_id: string;
      envs: Record<string, { base_url: string }>;
      routes: string[];
      viewports: string[];
    };
    expect(raw.version).toBe("1");
    expect(raw.project_id).toBe("smoke");
    expect(raw.envs.prod?.base_url).toBe(server.url);
    expect(raw.routes).toEqual(["/"]);
    expect(raw.viewports).toEqual(["desktop", "mobile"]);
  });
});
