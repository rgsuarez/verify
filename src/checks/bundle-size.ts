import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import type { BundleBudgetConfig, Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * Parse a consumer's build output and FAIL when JS/CSS bytes exceed the
 * declared budget. AI agents routinely pull in `import _ from "lodash"`
 * instead of per-function imports — Lighthouse catches the downstream perf
 * regression, but by then you've already shipped 400KB of noise. Direct
 * analysis of the artifact is a faster signal.
 *
 * Build-output detection (in order):
 *   1. Next    — `.next/static/chunks/*.js` + `.next/static/css/*.css`
 *   2. Astro   — `dist/_astro/*.js`        + `dist/_astro/*.css`
 *   3. Vite    — `dist/assets/*.js`        + `dist/assets/*.css`
 * If none found, check SKIPs with a clear message. viewport-agnostic.
 */
export const bundleSize: Check = {
  id: "bundle-size",
  tier: "P2",
  viewport_agnostic: true,
  async run(_ctx, manifest, route, viewport) {
    const start = performance.now();
    const budget = manifest.performance?.bundle_budget;
    if (budget === undefined) {
      return emptyResult(bundleSize.id, "SKIP", [], Math.round(performance.now() - start));
    }

    // projectRoot comes in via evidenceDir's grandparent (runs/<project>/<ts>).
    // Consumers invoke `verify run` from their repo root — use process.cwd()
    // which the orchestrator keeps stable.
    const projectRoot = process.cwd();
    const build = await detectBuildOutput(projectRoot);
    if (build === null) {
      return emptyResult(
        bundleSize.id,
        "SKIP",
        [
          {
            route,
            message: "no build output detected (looked in .next, dist) — run your build before `verify run`",
            severity: "warning",
          },
        ],
        Math.round(performance.now() - start),
      );
    }

    const issues: Issue[] = [];
    let suppressed = 0;
    const perRoute = budget.per_route?.[route] ?? budget;

    if (perRoute.js_bytes !== undefined && build.js_bytes > perRoute.js_bytes) {
      const msg = `JS bundle ${formatBytes(build.js_bytes)} exceeds budget ${formatBytes(perRoute.js_bytes)} (build: ${build.framework}, ${build.js_files.length} files)`;
      const sup = matchSuppression(manifest, bundleSize.id, route, viewport, msg);
      if (sup.matched) suppressed += 1;
      else issues.push({ route, message: msg, severity: "error", location: topFiles(build.js_files, 3) });
    }
    if (perRoute.css_bytes !== undefined && build.css_bytes > perRoute.css_bytes) {
      const msg = `CSS bundle ${formatBytes(build.css_bytes)} exceeds budget ${formatBytes(perRoute.css_bytes)} (build: ${build.framework}, ${build.css_files.length} files)`;
      const sup = matchSuppression(manifest, bundleSize.id, route, viewport, msg);
      if (sup.matched) suppressed += 1;
      else issues.push({ route, message: msg, severity: "error", location: topFiles(build.css_files, 3) });
    }

    const duration = Math.round(performance.now() - start);
    const failed = issues.some((i) => i.severity === "error");
    const result = emptyResult(bundleSize.id, failed ? "FAIL" : "PASS", issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    result.details = {
      framework: build.framework,
      js_bytes: build.js_bytes,
      css_bytes: build.css_bytes,
      js_files_count: build.js_files.length,
      css_files_count: build.css_files.length,
      ...(perRoute.js_bytes !== undefined ? { js_budget: perRoute.js_bytes } : {}),
      ...(perRoute.css_bytes !== undefined ? { css_budget: perRoute.css_bytes } : {}),
    };
    return result;
  },
};

export interface BuildOutput {
  framework: "next" | "astro" | "vite";
  js_files: Array<{ path: string; size: number }>;
  css_files: Array<{ path: string; size: number }>;
  js_bytes: number;
  css_bytes: number;
}

export async function detectBuildOutput(projectRoot: string): Promise<BuildOutput | null> {
  const candidates: Array<{
    framework: BuildOutput["framework"];
    js_dir: string;
    css_dir: string;
  }> = [
    { framework: "next", js_dir: ".next/static/chunks", css_dir: ".next/static/css" },
    { framework: "astro", js_dir: "dist/_astro", css_dir: "dist/_astro" },
    { framework: "vite", js_dir: "dist/assets", css_dir: "dist/assets" },
  ];
  for (const c of candidates) {
    const jsFiles = await listFilesByExt(join(projectRoot, c.js_dir), ".js");
    const cssFiles = await listFilesByExt(join(projectRoot, c.css_dir), ".css");
    if (jsFiles.length === 0 && cssFiles.length === 0) continue;
    return {
      framework: c.framework,
      js_files: jsFiles,
      css_files: cssFiles,
      js_bytes: jsFiles.reduce((a, f) => a + f.size, 0),
      css_bytes: cssFiles.reduce((a, f) => a + f.size, 0),
    };
  }
  return null;
}

async function listFilesByExt(dir: string, ext: string): Promise<Array<{ path: string; size: number }>> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const out: Array<{ path: string; size: number }> = [];
  for (const name of entries) {
    if (!name.endsWith(ext)) continue;
    const path = join(dir, name);
    try {
      const s = await stat(path);
      if (s.isFile()) out.push({ path, size: s.size });
    } catch {
      // transient file — skip
    }
  }
  // Sort largest-first so topFiles() lists meaningful offenders.
  return out.sort((a, b) => b.size - a.size);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)}MB`;
}

function topFiles(files: Array<{ path: string; size: number }>, n: number): string {
  const top = files.slice(0, n).map((f) => `${basename(f.path)} (${formatBytes(f.size)})`);
  const more = files.length > n ? ` (+${files.length - n} more)` : "";
  return top.join(", ") + more;
}

function basename(p: string): string {
  const slash = p.lastIndexOf("/");
  return slash >= 0 ? p.slice(slash + 1) : p;
}

export type { BundleBudgetConfig };
