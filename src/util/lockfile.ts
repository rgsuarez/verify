import { readFile } from "node:fs/promises";

/**
 * Lockfile package extraction. npm package-lock.json v1, v2, and v3.
 *
 * Lockfile shape recap:
 *   v1 — { "lockfileVersion": 1, "dependencies": { "<name>": { "version": "...", "dev": true|false, "dependencies": { ... } } } }
 *        Tree-recursive; each nested package is a duplicate at its own path.
 *
 *   v2 — { "lockfileVersion": 2, "packages": { "<path>": { ... } }, "dependencies": { ... } }
 *        Both `packages` (flat, path-keyed) and `dependencies` (legacy tree) present.
 *        Read from `packages` for canonical truth.
 *
 *   v3 — { "lockfileVersion": 3, "packages": { "<path>": { ... } } }
 *        `packages` only. Same shape as v2.packages.
 *
 * Path key in v2/v3:
 *   ""                           → the project itself (skip)
 *   "node_modules/foo"           → top-level dep `foo`
 *   "node_modules/foo/node_modules/bar"  → nested dep `bar` of `foo`
 */

export interface LockfilePackage {
  name: string;
  version: string;
  dev_only: boolean;
}

export class LockfileParseError extends Error {
  constructor(
    message: string,
    public readonly path: string,
  ) {
    super(message);
    this.name = "LockfileParseError";
  }
}

interface PackageLockV1Entry {
  version: string;
  dev?: boolean;
  dependencies?: Record<string, PackageLockV1Entry>;
}

interface PackageLockV1 {
  lockfileVersion?: 1;
  dependencies?: Record<string, PackageLockV1Entry>;
}

interface PackageLockV2OrV3Entry {
  version?: string;
  dev?: boolean;
  // peer/optional/etc. flags exist but don't change npm-install behavior for production trees
}

interface PackageLockV2OrV3 {
  lockfileVersion: 2 | 3;
  packages?: Record<string, PackageLockV2OrV3Entry>;
  dependencies?: Record<string, PackageLockV1Entry>;
}

type AnyPackageLock = PackageLockV1 | PackageLockV2OrV3;

/**
 * Read and parse a package-lock.json file from disk. Throws
 * LockfileParseError on missing-file, malformed-JSON, or unknown-version
 * conditions so callers can SKIP/ERROR with a clear message.
 */
export async function readLockfile(path: string): Promise<AnyPackageLock> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new LockfileParseError(`could not read lockfile: ${msg}`, path);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new LockfileParseError(`lockfile is not valid JSON: ${msg}`, path);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new LockfileParseError("lockfile root is not an object", path);
  }
  const obj = parsed as { lockfileVersion?: unknown };
  const version = obj.lockfileVersion;
  if (version !== undefined && version !== 1 && version !== 2 && version !== 3) {
    throw new LockfileParseError(`unsupported lockfileVersion=${String(version)} (supported: 1, 2, 3)`, path);
  }
  return parsed as AnyPackageLock;
}

/**
 * Extract a flat de-duplicated list of (name, version, dev_only) tuples.
 * Same (name, version) appearing as both prod and dev → dev_only: false
 * (production presence wins).
 *
 * Returns alphabetically-sorted-by-name list — deterministic for cache keys.
 */
export function extractPackages(lockfile: AnyPackageLock): LockfilePackage[] {
  const map = new Map<string, LockfilePackage>();

  if (lockfile.lockfileVersion === 2 || lockfile.lockfileVersion === 3) {
    const packages = (lockfile as PackageLockV2OrV3).packages ?? {};
    for (const [pathKey, entry] of Object.entries(packages)) {
      if (pathKey === "") continue; // root project itself
      if (entry.version === undefined) continue; // workspace alias entries
      const name = pathKeyToPackageName(pathKey);
      if (name === null) continue;
      mergePackage(map, { name, version: entry.version, dev_only: entry.dev === true });
    }
    if (map.size > 0) return sortPackages(map);
  }

  // v1 fallthrough — also fallback for v2 lockfiles that have no `packages` map
  const deps = (lockfile as PackageLockV1).dependencies ?? {};
  walkV1Deps(deps, map);
  return sortPackages(map);
}

function pathKeyToPackageName(pathKey: string): string | null {
  // "node_modules/foo" → "foo"
  // "node_modules/@scope/foo" → "@scope/foo"
  // "node_modules/foo/node_modules/@scope/bar" → "@scope/bar"
  const idx = pathKey.lastIndexOf("node_modules/");
  if (idx === -1) return null;
  return pathKey.slice(idx + "node_modules/".length);
}

function walkV1Deps(deps: Record<string, PackageLockV1Entry>, into: Map<string, LockfilePackage>): void {
  for (const [name, entry] of Object.entries(deps)) {
    if (typeof entry?.version === "string") {
      mergePackage(into, { name, version: entry.version, dev_only: entry.dev === true });
    }
    if (entry?.dependencies !== undefined) {
      walkV1Deps(entry.dependencies, into);
    }
  }
}

function mergePackage(into: Map<string, LockfilePackage>, pkg: LockfilePackage): void {
  const key = `${pkg.name}@${pkg.version}`;
  const existing = into.get(key);
  if (existing === undefined) {
    into.set(key, pkg);
    return;
  }
  // Production presence wins — if any occurrence is non-dev, the package is non-dev.
  if (existing.dev_only && !pkg.dev_only) {
    into.set(key, pkg);
  }
}

function sortPackages(map: Map<string, LockfilePackage>): LockfilePackage[] {
  return Array.from(map.values()).sort((a, b) => {
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return a.version.localeCompare(b.version);
  });
}
