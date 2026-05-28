import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bundleSize, detectBuildOutput } from "../../../src/checks/bundle-size.js";
import type { CheckContext } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

function makeCtx(): CheckContext {
  return {
    page: { url: () => "https://x.test/" } as Page,
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: [],
    logger: silentLogger,
    evidenceDir: "/tmp",
    now: () => new Date(),
  };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "test",
  envs: { prod: { base_url: "https://x.test" } },
  routes: ["/"],
  viewports: ["desktop"],
};

describe("check: bundle-size", () => {
  let fixtureDir: string;
  let originalCwd: string;

  beforeEach(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), "verify-bundle-"));
    originalCwd = process.cwd();
    process.chdir(fixtureDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  it("SKIPs when no bundle_budget declared", async () => {
    const result = await bundleSize.run(makeCtx(), baseManifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("SKIPs with a warning when no build output exists", async () => {
    const manifest: Manifest = {
      ...baseManifest,
      performance: { bundle_budget: { js_bytes: 100_000 } },
    };
    const result = await bundleSize.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues[0]?.message).toMatch(/no build output detected/);
  });

  it("detects a Next.js build and PASSes under budget", async () => {
    await mkdir(join(fixtureDir, ".next", "static", "chunks"), { recursive: true });
    await writeFile(join(fixtureDir, ".next", "static", "chunks", "main.js"), "x".repeat(10_000));
    const manifest: Manifest = {
      ...baseManifest,
      performance: { bundle_budget: { js_bytes: 50_000 } },
    };
    const result = await bundleSize.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.details?.framework).toBe("next");
    expect(result.details?.js_bytes).toBe(10_000);
  });

  it("FAILs when JS bytes exceed budget", async () => {
    await mkdir(join(fixtureDir, ".next", "static", "chunks"), { recursive: true });
    await writeFile(join(fixtureDir, ".next", "static", "chunks", "main.js"), "x".repeat(100_000));
    await writeFile(join(fixtureDir, ".next", "static", "chunks", "vendor.js"), "y".repeat(50_000));
    const manifest: Manifest = {
      ...baseManifest,
      performance: { bundle_budget: { js_bytes: 100_000 } },
    };
    const result = await bundleSize.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("JS bundle");
    expect(result.issues[0]?.message).toContain("exceeds budget");
    expect(result.issues[0]?.location).toContain("main.js");
  });

  it("detects Astro output at dist/_astro", async () => {
    await mkdir(join(fixtureDir, "dist", "_astro"), { recursive: true });
    await writeFile(join(fixtureDir, "dist", "_astro", "index.abc.js"), "x".repeat(5_000));
    const build = await detectBuildOutput(fixtureDir);
    expect(build?.framework).toBe("astro");
    expect(build?.js_bytes).toBe(5_000);
  });

  it("detects Vite output at dist/assets when Astro path is absent", async () => {
    await mkdir(join(fixtureDir, "dist", "assets"), { recursive: true });
    await writeFile(join(fixtureDir, "dist", "assets", "index-abc.js"), "x".repeat(3_000));
    const build = await detectBuildOutput(fixtureDir);
    expect(build?.framework).toBe("vite");
  });

  it("per_route override takes precedence over default", async () => {
    await mkdir(join(fixtureDir, ".next", "static", "chunks"), { recursive: true });
    await writeFile(join(fixtureDir, ".next", "static", "chunks", "main.js"), "x".repeat(80_000));
    const manifest: Manifest = {
      ...baseManifest,
      performance: {
        bundle_budget: {
          js_bytes: 10_000, // default would FAIL
          per_route: { "/": { js_bytes: 200_000 } }, // but this route is allowed more
        },
      },
    };
    const result = await bundleSize.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });
});
