import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

/**
 * Stack variants the briefing layer has fix templates for. `monorepo-mixed`
 * means "this project contains multiple workspaces, more than one framework
 * in use" — the briefing resolver walks into the right workspace to pick a
 * per-finding template.
 */
export type Stack =
  | "next-app-router-15"
  | "next-pages-router-14"
  | "astro-4"
  | "react-vite-6"
  | "generic"
  | "monorepo-mixed";

export const KNOWN_STACKS: readonly Stack[] = [
  "next-app-router-15",
  "next-pages-router-14",
  "astro-4",
  "react-vite-6",
  "generic",
  "monorepo-mixed",
];

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
}

export interface WorkspaceDetection {
  path: string; // relative to projectRoot
  stack: Exclude<Stack, "monorepo-mixed">;
  signals: string[];
}

interface CachedState {
  stack: Stack;
  detected_at: string;
  signals: string[];
  workspaces?: WorkspaceDetection[];
}

/**
 * Infer the consumer's web stack. Handles single-repo AND monorepo layouts
 * (npm workspaces, yarn workspaces, pnpm-workspace.yaml, lerna.json, nx.json).
 *
 * Cache: `<projectRoot>/.verify/project-state.json` with workspace breakdown
 * when monorepo. Reading the cache is ~instant; detection walks the fs.
 */
export async function detectStack(projectRoot: string): Promise<Stack> {
  const cachePath = join(projectRoot, ".verify", "project-state.json");
  const cached = await readCache(cachePath);
  if (cached !== null) return cached.stack;

  const result = await detectFresh(projectRoot);
  await writeCache(cachePath, {
    stack: result.stack,
    detected_at: new Date().toISOString(),
    signals: result.signals,
    ...(result.workspaces !== undefined ? { workspaces: result.workspaces } : {}),
  });
  return result.stack;
}

/**
 * Resolve the stack for a specific path inside a project. In a monorepo, this
 * walks up from `targetPath` to the nearest package.json with a framework dep
 * and returns that workspace's detected stack. Single-repo cases return the
 * project-level stack. Missing workspace → "generic".
 *
 * Used by the briefing layer to pick fix templates per-finding when the top-
 * level stack is `monorepo-mixed`.
 */
export async function workspaceStackFor(
  projectRoot: string,
  targetPath: string,
): Promise<Exclude<Stack, "monorepo-mixed">> {
  const cachePath = join(projectRoot, ".verify", "project-state.json");
  const cached = await readCache(cachePath);
  if (cached === null || cached.workspaces === undefined || cached.workspaces.length === 0) {
    // Not a monorepo (or uncached) — fall back to top-level detection.
    const s = cached?.stack ?? (await detectStack(projectRoot));
    return s === "monorepo-mixed" ? "generic" : s;
  }

  // Find the longest-prefix workspace path that contains targetPath.
  const rel = relative(projectRoot, resolve(projectRoot, targetPath));
  let best: WorkspaceDetection | null = null;
  for (const ws of cached.workspaces) {
    if (rel === ws.path || rel.startsWith(ws.path + "/") || rel.startsWith(ws.path + "\\")) {
      if (best === null || ws.path.length > best.path.length) best = ws;
    }
  }
  return best?.stack ?? "generic";
}

interface DetectFreshResult {
  stack: Stack;
  signals: string[];
  workspaces?: WorkspaceDetection[];
}

async function detectFresh(projectRoot: string): Promise<DetectFreshResult> {
  const pkg = await readPackageJson(projectRoot);

  // Monorepo detection — check for workspace markers first; those take priority
  // over single-repo detection because the root's deps (turbo, eslint, etc.)
  // typically don't include the per-workspace framework.
  const workspaceGlobs = await collectWorkspaceGlobs(projectRoot, pkg);
  if (workspaceGlobs.length > 0) {
    const workspaces = await detectWorkspaces(projectRoot, workspaceGlobs);
    if (workspaces.length > 0) {
      const stacks = new Set(workspaces.map((w) => w.stack).filter((s) => s !== "generic"));
      const dominant: Stack =
        stacks.size === 0 ? "generic" : stacks.size === 1 ? (stacks.values().next().value as Stack) : "monorepo-mixed";
      return {
        stack: dominant,
        signals: [`monorepo detected (${workspaces.length} workspace${workspaces.length === 1 ? "" : "s"})`],
        workspaces,
      };
    }
  }

  // Single-repo detection (unchanged behavior — this is the most common case).
  return detectSingleRepo(projectRoot, pkg);
}

async function detectSingleRepo(projectRoot: string, pkg: PackageJson | null): Promise<DetectFreshResult> {
  const signals: string[] = [];
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const nextVersion = deps["next"];
  const astroVersion = deps["astro"];

  if (nextVersion !== undefined) {
    signals.push(`next@${nextVersion}`);
    const major = pickMajor(nextVersion);
    const hasApp = await pathExists(join(projectRoot, "app"));
    const hasSrcApp = await pathExists(join(projectRoot, "src", "app"));
    const hasPages = await pathExists(join(projectRoot, "pages"));
    if (hasApp || hasSrcApp) {
      signals.push("app/ directory present");
      if (major !== null && major >= 13) {
        return { stack: "next-app-router-15", signals };
      }
    }
    if (hasPages) {
      signals.push("pages/ directory present");
      return { stack: "next-pages-router-14", signals };
    }
    return { stack: "next-app-router-15", signals: [...signals, "no app/ or pages/ — defaulting to app router"] };
  }

  if (astroVersion !== undefined) {
    signals.push(`astro@${astroVersion}`);
    const major = pickMajor(astroVersion);
    if (major === null || major >= 3) return { stack: "astro-4", signals };
  }

  // React + Vite SPA: no Next, no Astro, but has both react and vite deps.
  // Catches monorepo apps/portal + apps/admin (React 19 + Vite 6) layouts.
  const reactVersion = deps["react"];
  const viteVersion = deps["vite"];
  if (reactVersion !== undefined && viteVersion !== undefined) {
    signals.push(`react@${reactVersion}`);
    signals.push(`vite@${viteVersion}`);
    return { stack: "react-vite-6", signals };
  }

  return { stack: "generic", signals: [...signals, "no recognized framework"] };
}

async function collectWorkspaceGlobs(projectRoot: string, pkg: PackageJson | null): Promise<string[]> {
  const globs = new Set<string>();

  // npm / yarn workspaces (supports both string[] and { packages: [] })
  const ws = pkg?.workspaces;
  if (Array.isArray(ws)) ws.forEach((g) => globs.add(g));
  else if (ws && typeof ws === "object" && Array.isArray(ws.packages)) ws.packages.forEach((g) => globs.add(g));

  // pnpm-workspace.yaml — shallow parse: extract lines under `packages:` that
  // start with `-`. Full YAML parser would be overkill.
  if (await pathExists(join(projectRoot, "pnpm-workspace.yaml"))) {
    try {
      const yaml = await readFile(join(projectRoot, "pnpm-workspace.yaml"), "utf8");
      let inPackages = false;
      for (const rawLine of yaml.split("\n")) {
        const line = rawLine.replace(/#.*/, ""); // strip comments
        if (/^packages\s*:/.test(line)) {
          inPackages = true;
          continue;
        }
        if (inPackages) {
          const m = /^\s*-\s*["']?([^"'#\s]+)["']?\s*$/.exec(line);
          if (m?.[1] !== undefined) globs.add(m[1]);
          else if (line.trim() !== "" && !/^\s/.test(rawLine)) inPackages = false;
        }
      }
    } catch {
      // ignore parse errors — fall through to other detectors
    }
  }

  // lerna.json
  if (await pathExists(join(projectRoot, "lerna.json"))) {
    try {
      const lerna = JSON.parse(await readFile(join(projectRoot, "lerna.json"), "utf8")) as { packages?: string[] };
      if (Array.isArray(lerna.packages)) lerna.packages.forEach((g) => globs.add(g));
    } catch {
      // ignore
    }
  }

  // nx.json (default convention: apps/*, libs/*, packages/*)
  if (await pathExists(join(projectRoot, "nx.json"))) {
    globs.add("apps/*");
    globs.add("libs/*");
    globs.add("packages/*");
  }

  return Array.from(globs);
}

async function detectWorkspaces(projectRoot: string, globs: string[]): Promise<WorkspaceDetection[]> {
  const dirs = await expandGlobs(projectRoot, globs);
  const results: WorkspaceDetection[] = [];
  for (const dir of dirs) {
    const wsPkgPath = join(dir, "package.json");
    if (!(await pathExists(wsPkgPath))) continue;
    const wsPkg = await readPackageJsonAt(wsPkgPath);
    const detection = await detectSingleRepo(dir, wsPkg);
    // Skip generic workspaces unless they're the only signal — keeps the cache
    // readable. Actually: keep them so workspaceStackFor() gets full coverage.
    results.push({
      path: relative(projectRoot, dir),
      stack: detection.stack as Exclude<Stack, "monorepo-mixed">,
      signals: detection.signals,
    });
  }
  return results;
}

/**
 * Expand workspace glob patterns to concrete directories. Supports:
 *   - literal paths ("apps/portal")
 *   - trailing-star globs ("apps/*", "packages/*")
 * Does NOT support nested globs or negation (not needed for verify's
 * use case — framework detection doesn't warrant a full minimatch dep).
 */
async function expandGlobs(projectRoot: string, globs: string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const g of globs) {
    if (!g.includes("*")) {
      out.add(resolve(projectRoot, g));
      continue;
    }
    const starIdx = g.indexOf("*");
    const beforeStar = g.slice(0, starIdx);
    const afterStar = g.slice(starIdx + 1);
    if (beforeStar.includes("*") || afterStar.includes("*")) continue; // unsupported multi-glob
    const parentRel = beforeStar.replace(/\/$/, "");
    const parentAbs = resolve(projectRoot, parentRel);
    try {
      const entries = await readdir(parentAbs, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (afterStar !== "" && !entry.name.endsWith(afterStar)) continue;
        out.add(join(parentAbs, entry.name));
      }
    } catch {
      // parent doesn't exist — glob resolves to nothing
    }
  }
  return Array.from(out);
}

function pickMajor(versionRange: string): number | null {
  const match = /([0-9]+)/.exec(versionRange);
  return match?.[1] !== undefined ? Number.parseInt(match[1], 10) : null;
}

async function readPackageJson(projectRoot: string): Promise<PackageJson | null> {
  return readPackageJsonAt(join(projectRoot, "package.json"));
}

async function readPackageJsonAt(path: string): Promise<PackageJson | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as PackageJson;
  } catch {
    return null;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readCache(path: string): Promise<CachedState | null> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as Partial<CachedState>;
    if (parsed.stack === undefined) return null;
    if (!(KNOWN_STACKS as readonly string[]).includes(parsed.stack)) return null;
    return parsed as CachedState;
  } catch {
    return null;
  }
}

async function writeCache(path: string, state: CachedState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state, null, 2) + "\n", "utf8");
}
