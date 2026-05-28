import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { extractPackages, LockfileParseError, readLockfile } from "../../src/util/lockfile.js";

let workdir: string;

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), "verify-lockfile-test-"));
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

async function writeLock(name: string, body: unknown): Promise<string> {
  const path = join(workdir, name);
  await writeFile(path, JSON.stringify(body), "utf8");
  return path;
}

describe("util/lockfile — readLockfile", () => {
  it("throws LockfileParseError on missing file with the path stamped", async () => {
    const path = join(workdir, "nope.json");
    await expect(readLockfile(path)).rejects.toMatchObject({ name: "LockfileParseError", path });
  });

  it("throws LockfileParseError on malformed JSON", async () => {
    const path = join(workdir, "bad.json");
    await writeFile(path, "{ not json", "utf8");
    await expect(readLockfile(path)).rejects.toMatchObject({ name: "LockfileParseError" });
  });

  it("throws LockfileParseError on unsupported lockfileVersion", async () => {
    const path = await writeLock("v99.json", { lockfileVersion: 99 });
    await expect(readLockfile(path)).rejects.toMatchObject({ name: "LockfileParseError" });
  });

  it("accepts v3 lockfile", async () => {
    const path = await writeLock("ok.json", {
      lockfileVersion: 3,
      packages: { "": { name: "test" }, "node_modules/foo": { version: "1.0.0" } },
    });
    const lf = await readLockfile(path);
    expect(lf.lockfileVersion).toBe(3);
  });
});

describe("util/lockfile — extractPackages", () => {
  it("v3: parses node_modules/foo entries, skips empty root", () => {
    const pkgs = extractPackages({
      lockfileVersion: 3,
      packages: {
        "": { version: "0.0.0" },
        "node_modules/foo": { version: "1.0.0" },
        "node_modules/bar": { version: "2.0.0", dev: true },
      },
    });
    expect(pkgs).toEqual([
      { name: "bar", version: "2.0.0", dev_only: true },
      { name: "foo", version: "1.0.0", dev_only: false },
    ]);
  });

  it("v3: handles scoped packages", () => {
    const pkgs = extractPackages({
      lockfileVersion: 3,
      packages: { "node_modules/@scope/foo": { version: "1.2.3" } },
    });
    expect(pkgs).toEqual([{ name: "@scope/foo", version: "1.2.3", dev_only: false }]);
  });

  it("v3: handles nested duplicates — production presence wins over dev", () => {
    const pkgs = extractPackages({
      lockfileVersion: 3,
      packages: {
        "node_modules/foo": { version: "1.0.0", dev: true },
        "node_modules/bar/node_modules/foo": { version: "1.0.0" },
      },
    });
    expect(pkgs).toHaveLength(1);
    expect(pkgs[0]?.dev_only).toBe(false);
  });

  it("v3: nested-dep path keys extract the inner package name", () => {
    const pkgs = extractPackages({
      lockfileVersion: 3,
      packages: { "node_modules/parent/node_modules/@scope/child": { version: "1.0.0" } },
    });
    expect(pkgs).toEqual([{ name: "@scope/child", version: "1.0.0", dev_only: false }]);
  });

  it("v2: prefers packages map over legacy dependencies tree", () => {
    const pkgs = extractPackages({
      lockfileVersion: 2,
      packages: { "node_modules/foo": { version: "1.0.0" } },
      dependencies: { foo: { version: "9.9.9" } },
    });
    expect(pkgs).toEqual([{ name: "foo", version: "1.0.0", dev_only: false }]);
  });

  it("v1: walks dependencies tree recursively", () => {
    const pkgs = extractPackages({
      lockfileVersion: 1,
      dependencies: {
        foo: {
          version: "1.0.0",
          dependencies: {
            bar: { version: "2.0.0" },
          },
        },
        baz: { version: "3.0.0", dev: true },
      },
    });
    expect(pkgs).toEqual([
      { name: "bar", version: "2.0.0", dev_only: false },
      { name: "baz", version: "3.0.0", dev_only: true },
      { name: "foo", version: "1.0.0", dev_only: false },
    ]);
  });

  it("returns deterministic alphabetical order", () => {
    const pkgs = extractPackages({
      lockfileVersion: 3,
      packages: {
        "node_modules/zzz": { version: "1.0.0" },
        "node_modules/aaa": { version: "1.0.0" },
        "node_modules/mmm": { version: "1.0.0" },
      },
    });
    expect(pkgs.map((p) => p.name)).toEqual(["aaa", "mmm", "zzz"]);
  });

  it("LockfileParseError preserves path in toString-like access", () => {
    const e = new LockfileParseError("oops", "/tmp/x.json");
    expect(e.path).toBe("/tmp/x.json");
    expect(e.name).toBe("LockfileParseError");
  });
});
