import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { detectStack, workspaceStackFor } from "../../src/runner/detect-stack.js";

let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "verify-stack-"));
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function pkg(deps: Record<string, string>): Promise<void> {
  await writeFile(join(tmp, "package.json"), JSON.stringify({ dependencies: deps }), "utf8");
}

describe("detectStack", () => {
  it("returns 'generic' when no package.json exists", async () => {
    expect(await detectStack(tmp)).toBe("generic");
  });

  it("detects next-app-router-15 from next dep + app/ dir", async () => {
    await pkg({ next: "^15.0.0" });
    await mkdir(join(tmp, "app"));
    expect(await detectStack(tmp)).toBe("next-app-router-15");
  });

  it("detects next-app-router-15 from src/app/ dir variant", async () => {
    await pkg({ next: "15.1.0" });
    await mkdir(join(tmp, "src", "app"), { recursive: true });
    expect(await detectStack(tmp)).toBe("next-app-router-15");
  });

  it("detects next-pages-router-14 from next dep + pages/ dir", async () => {
    await pkg({ next: "^14.0.0" });
    await mkdir(join(tmp, "pages"));
    expect(await detectStack(tmp)).toBe("next-pages-router-14");
  });

  it("detects astro-4 from astro dep", async () => {
    await pkg({ astro: "^4.0.0" });
    expect(await detectStack(tmp)).toBe("astro-4");
  });

  it("detects react-vite-6 when react + vite both present with no Next or Astro", async () => {
    await pkg({ react: "^19.0.0", vite: "^6.0.0" });
    expect(await detectStack(tmp)).toBe("react-vite-6");
  });

  it("returns 'generic' for truly unknown framework", async () => {
    await pkg({ solid: "^1.0.0" });
    expect(await detectStack(tmp)).toBe("generic");
  });

  it("returns 'generic' when react exists without vite (might be Remix, Gatsby, or SSR)", async () => {
    await pkg({ react: "^18.0.0" });
    expect(await detectStack(tmp)).toBe("generic");
  });

  it("caches result to .verify/project-state.json", async () => {
    await pkg({ astro: "^4.0.0" });
    await detectStack(tmp);
    const cache = JSON.parse(
      await (await import("node:fs/promises")).readFile(join(tmp, ".verify", "project-state.json"), "utf8"),
    ) as { stack: string; signals: string[] };
    expect(cache.stack).toBe("astro-4");
    expect(cache.signals.some((s) => s.startsWith("astro@"))).toBe(true);
  });
});

describe("detectStack — monorepo (F1)", () => {
  async function pkgWithWorkspaces(content: {
    workspaces?: string[] | { packages?: string[] };
    dependencies?: Record<string, string>;
  }): Promise<void> {
    await writeFile(join(tmp, "package.json"), JSON.stringify(content), "utf8");
  }
  async function childPkg(dir: string, deps: Record<string, string>, routerHint?: "app" | "pages"): Promise<void> {
    await mkdir(join(tmp, dir), { recursive: true });
    await writeFile(join(tmp, dir, "package.json"), JSON.stringify({ dependencies: deps }), "utf8");
    if (routerHint !== undefined) await mkdir(join(tmp, dir, routerHint), { recursive: true });
  }

  it("detects npm workspaces array form + single Next app = next-app-router-15", async () => {
    await pkgWithWorkspaces({ workspaces: ["apps/*"] });
    await childPkg("apps/web", { next: "^15.0.0" }, "app");
    expect(await detectStack(tmp)).toBe("next-app-router-15");
  });

  it("detects npm workspaces object form + single Astro app = astro-4", async () => {
    await pkgWithWorkspaces({ workspaces: { packages: ["apps/*"] } });
    await childPkg("apps/site", { astro: "^4.0.0" });
    expect(await detectStack(tmp)).toBe("astro-4");
  });

  it("detects pnpm-workspace.yaml", async () => {
    await pkgWithWorkspaces({});
    await writeFile(join(tmp, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n  - 'libs/*'\n", "utf8");
    await childPkg("apps/web", { next: "^15.0.0" }, "app");
    expect(await detectStack(tmp)).toBe("next-app-router-15");
  });

  it("detects lerna.json", async () => {
    await pkgWithWorkspaces({});
    await writeFile(join(tmp, "lerna.json"), JSON.stringify({ packages: ["packages/*"] }), "utf8");
    await childPkg("packages/core", { astro: "^4.0.0" });
    expect(await detectStack(tmp)).toBe("astro-4");
  });

  it("mixed frameworks → monorepo-mixed + workspace breakdown in cache", async () => {
    await pkgWithWorkspaces({ workspaces: ["apps/*"] });
    await childPkg("apps/portal", { next: "^15.0.0" }, "app");
    await childPkg("apps/marketing", { astro: "^4.0.0" });
    expect(await detectStack(tmp)).toBe("monorepo-mixed");
    const cache = JSON.parse(
      await (await import("node:fs/promises")).readFile(join(tmp, ".verify", "project-state.json"), "utf8"),
    ) as { stack: string; workspaces?: Array<{ path: string; stack: string }> };
    expect(cache.stack).toBe("monorepo-mixed");
    expect(cache.workspaces).toBeDefined();
    const paths = cache.workspaces!.map((w) => w.path).sort();
    expect(paths).toContain("apps/portal");
    expect(paths).toContain("apps/marketing");
  });

  it("workspaceStackFor resolves the right per-workspace stack", async () => {
    await pkgWithWorkspaces({ workspaces: ["apps/*"] });
    await childPkg("apps/portal", { next: "^15.0.0" }, "app");
    await childPkg("apps/marketing", { astro: "^4.0.0" });
    await detectStack(tmp); // populate cache
    expect(await workspaceStackFor(tmp, "apps/portal")).toBe("next-app-router-15");
    expect(await workspaceStackFor(tmp, "apps/marketing")).toBe("astro-4");
    expect(await workspaceStackFor(tmp, "apps/portal/src/foo.tsx")).toBe("next-app-router-15");
  });

  it("workspaceStackFor falls back to generic when no match", async () => {
    await pkgWithWorkspaces({ workspaces: ["apps/*"] });
    await childPkg("apps/portal", { next: "^15.0.0" }, "app");
    await detectStack(tmp);
    expect(await workspaceStackFor(tmp, "some/unrelated/path")).toBe("generic");
  });
});

describe("resolveFixTemplate", () => {
  it("returns framework-specific template for known (check, stack)", async () => {
    const { resolveFixTemplate } = await import("../../src/briefing/fixes.js");
    const fix = resolveFixTemplate("canonical-host", "next-app-router-15");
    expect(fix).not.toBeNull();
    expect(fix).toContain("metadataBase");
    expect(fix).toContain("alternates");
  });

  it("returns generic prose fallback for unknown stack", async () => {
    const { resolveFixTemplate } = await import("../../src/briefing/fixes.js");
    const fix = resolveFixTemplate("canonical-host", "unknown-stack-7");
    expect(fix).not.toBeNull();
    expect(fix).toContain("link rel=");
  });

  it("returns null for unknown check id", async () => {
    const { resolveFixTemplate } = await import("../../src/briefing/fixes.js");
    expect(resolveFixTemplate("nonexistent-check", "next-app-router-15")).toBeNull();
  });

  it("returns react-vite-6-specific template for react-vite-6 stack", async () => {
    const { resolveFixTemplate } = await import("../../src/briefing/fixes.js");
    const fix = resolveFixTemplate("canonical-host", "react-vite-6");
    expect(fix).not.toBeNull();
    expect(fix).toContain("react-helmet-async");
  });

  it("returns react-vite-6 accessibility template (new in 0.7.0)", async () => {
    const { resolveFixTemplate } = await import("../../src/briefing/fixes.js");
    const fix = resolveFixTemplate("accessibility", "react-vite-6");
    expect(fix).not.toBeNull();
    expect(fix).toContain("axe-core");
  });
});
