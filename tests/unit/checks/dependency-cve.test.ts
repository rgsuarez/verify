import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dependencyCve } from "../../../src/checks/dependency-cve.js";
import type { CheckContext } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

let workdir: string;
let originalCwd: string;

beforeEach(async () => {
  originalCwd = process.cwd();
  workdir = await mkdtemp(join(tmpdir(), "verify-cve-test-"));
  process.chdir(workdir);
});

afterEach(async () => {
  process.chdir(originalCwd);
  await rm(workdir, { recursive: true, force: true });
});

function makeCtx(): CheckContext {
  return {
    page: { url: () => "https://x.test/" } as Page,
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: [],
    logger: silentLogger,
    evidenceDir: workdir,
    now: () => new Date("2026-04-18T10:00:00Z"),
  };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "test",
  envs: { prod: { base_url: "https://x.test" } },
  routes: ["/"],
  viewports: ["desktop"],
};

async function writeLockfile(name: string, body: unknown): Promise<void> {
  await writeFile(join(workdir, name), JSON.stringify(body), "utf8");
}

interface OsvBatchResult {
  results: Array<{ vulns?: Array<{ id: string }> }>;
}

function mockFetch(handler: (url: string, init?: RequestInit) => Response): typeof fetch {
  const orig = global.fetch;
  const fn = ((url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    return Promise.resolve(handler(u, init));
  }) as typeof fetch;
  global.fetch = fn;
  return orig;
}

function restoreFetch(orig: typeof fetch): void {
  global.fetch = orig;
}

describe("check: dependency-cve", () => {
  it("SKIP with warning when no lockfile exists", async () => {
    const result = await dependencyCve.run(makeCtx(), baseManifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues[0]?.severity).toBe("warning");
    expect(result.issues[0]?.message).toContain("requires package-lock.json");
  });

  it("SKIP when expectations.dependency_cve.enabled is false", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: { "node_modules/foo": { version: "1.0.0" } },
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { dependency_cve: { enabled: false } },
    };
    const result = await dependencyCve.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("ERROR on malformed lockfile JSON", async () => {
    await writeFile(join(workdir, "package-lock.json"), "{ not json", "utf8");
    const result = await dependencyCve.run(makeCtx(), baseManifest, "/", "desktop");
    expect(result.status).toBe("ERROR");
    expect(result.issues[0]?.message).toContain("lockfile parse failed");
  });

  it("PASS on lockfile with no packages (empty project)", async () => {
    await writeLockfile("package-lock.json", { lockfileVersion: 3, packages: { "": { version: "1.0.0" } } });
    const orig = mockFetch(() => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    try {
      const result = await dependencyCve.run(makeCtx(), baseManifest, "/", "desktop");
      expect(result.status).toBe("PASS");
    } finally {
      restoreFetch(orig);
    }
  });

  it("PASS when OSV reports no vulns for any package", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: {
        "node_modules/foo": { version: "1.0.0" },
        "node_modules/bar": { version: "2.0.0" },
      },
    });
    const orig = mockFetch((_url, init) => {
      const body = JSON.parse(init?.body as string) as { queries: unknown[] };
      const results: OsvBatchResult["results"] = body.queries.map(() => ({ vulns: [] }));
      return new Response(JSON.stringify({ results }), { status: 200 });
    });
    try {
      const result = await dependencyCve.run(makeCtx(), baseManifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      expect(result.details?.["packages_scanned"]).toBe(2);
    } finally {
      restoreFetch(orig);
    }
  });

  it("FAIL on a single critical CVE at default max_severity 'high'", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: { "node_modules/lodash": { version: "4.17.20" } },
    });
    const orig = mockFetch((url) => {
      if (url.endsWith("/v1/querybatch")) {
        return new Response(
          JSON.stringify({ results: [{ vulns: [{ id: "GHSA-35jh-r3h4-6jhm" }] }] }),
          { status: 200 },
        );
      }
      // detail fetch
      return new Response(
        JSON.stringify({
          id: "GHSA-35jh-r3h4-6jhm",
          summary: "Command Injection in lodash",
          severity: [{ type: "CVSS_V3", score: "7.2" }],
          affected: [
            {
              package: { ecosystem: "npm", name: "lodash" },
              ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }],
            },
          ],
        }),
        { status: 200 },
      );
    });
    try {
      const result = await dependencyCve.run(makeCtx(), baseManifest, "/", "desktop");
      expect(result.status).toBe("FAIL");
      expect(result.issues[0]?.severity).toBe("error");
      expect(result.issues[0]?.message).toContain("lodash@4.17.20");
      expect(result.issues[0]?.message).toContain("GHSA-35jh-r3h4-6jhm");
      expect(result.issues[0]?.message).toContain("4.17.21");
      expect(result.issues[0]?.location).toContain("osv.dev");
    } finally {
      restoreFetch(orig);
    }
  });

  it("WARN (not FAIL) on a medium CVE when max_severity='high'", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: { "node_modules/foo": { version: "1.0.0" } },
    });
    const orig = mockFetch((url) => {
      if (url.endsWith("/v1/querybatch")) {
        return new Response(JSON.stringify({ results: [{ vulns: [{ id: "GHSA-medium" }] }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "GHSA-medium",
          summary: "minor issue",
          severity: [{ type: "CVSS_V3", score: "5.0" }],
        }),
        { status: 200 },
      );
    });
    try {
      const result = await dependencyCve.run(makeCtx(), baseManifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      expect(result.issues[0]?.severity).toBe("warning");
    } finally {
      restoreFetch(orig);
    }
  });

  it("FAIL on medium CVE when max_severity='medium'", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: { "node_modules/foo": { version: "1.0.0" } },
    });
    const orig = mockFetch((url) => {
      if (url.endsWith("/v1/querybatch")) {
        return new Response(JSON.stringify({ results: [{ vulns: [{ id: "G-x" }] }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "G-x", severity: [{ type: "CVSS_V3", score: "5.0" }] }), {
        status: 200,
      });
    });
    try {
      const manifest: Manifest = {
        ...baseManifest,
        expectations: { dependency_cve: { max_severity: "medium" } },
      };
      const result = await dependencyCve.run(makeCtx(), manifest, "/", "desktop");
      expect(result.status).toBe("FAIL");
    } finally {
      restoreFetch(orig);
    }
  });

  it("ignores devDependencies by default", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: {
        "node_modules/dev-only": { version: "1.0.0", dev: true },
      },
    });
    let queriedCount = 0;
    const orig = mockFetch((url, init) => {
      if (url.endsWith("/v1/querybatch")) {
        const body = JSON.parse(init?.body as string) as { queries: unknown[] };
        queriedCount = body.queries.length;
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    try {
      const result = await dependencyCve.run(makeCtx(), baseManifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      expect(queriedCount).toBe(0);
      expect(result.details?.["packages_scanned"]).toBe(0);
    } finally {
      restoreFetch(orig);
    }
  });

  it("scans devDependencies when ignore_dev=false", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: {
        "node_modules/dev-only": { version: "1.0.0", dev: true },
      },
    });
    let queriedCount = 0;
    const orig = mockFetch((url, init) => {
      if (url.endsWith("/v1/querybatch")) {
        const body = JSON.parse(init?.body as string) as { queries: unknown[] };
        queriedCount = body.queries.length;
        return new Response(JSON.stringify({ results: [{ vulns: [] }] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    try {
      const manifest: Manifest = {
        ...baseManifest,
        expectations: { dependency_cve: { ignore_dev: false } },
      };
      const result = await dependencyCve.run(makeCtx(), manifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      expect(queriedCount).toBe(1);
    } finally {
      restoreFetch(orig);
    }
  });

  it("ignore_cves[] suppresses matching findings", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: { "node_modules/foo": { version: "1.0.0" } },
    });
    const orig = mockFetch((url) => {
      if (url.endsWith("/v1/querybatch")) {
        return new Response(JSON.stringify({ results: [{ vulns: [{ id: "GHSA-known-fp" }] }] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    try {
      const manifest: Manifest = {
        ...baseManifest,
        expectations: { dependency_cve: { ignore_cves: ["GHSA-known-fp"] } },
      };
      const result = await dependencyCve.run(makeCtx(), manifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      expect(result.issues).toHaveLength(0);
    } finally {
      restoreFetch(orig);
    }
  });

  it("ignore_cves[] also matches via OSV aliases (e.g. CVE → GHSA)", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: { "node_modules/foo": { version: "1.0.0" } },
    });
    const orig = mockFetch((url) => {
      if (url.endsWith("/v1/querybatch")) {
        return new Response(JSON.stringify({ results: [{ vulns: [{ id: "GHSA-x" }] }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ id: "GHSA-x", aliases: ["CVE-2024-12345"], severity: [{ type: "CVSS_V3", score: "9.0" }] }),
        { status: 200 },
      );
    });
    try {
      const manifest: Manifest = {
        ...baseManifest,
        expectations: { dependency_cve: { ignore_cves: ["CVE-2024-12345"] } },
      };
      const result = await dependencyCve.run(makeCtx(), manifest, "/", "desktop");
      expect(result.status).toBe("PASS");
    } finally {
      restoreFetch(orig);
    }
  });

  it("SKIP (not FAIL) when OSV.dev returns 5xx", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: { "node_modules/foo": { version: "1.0.0" } },
    });
    const orig = mockFetch(() => new Response("server error", { status: 503 }));
    try {
      const result = await dependencyCve.run(makeCtx(), baseManifest, "/", "desktop");
      expect(result.status).toBe("SKIP");
      expect(result.issues[0]?.severity).toBe("warning");
      expect(result.issues[0]?.message).toContain("OSV.dev unreachable");
    } finally {
      restoreFetch(orig);
    }
  });

  it("uses the cache on second run (no extra fetch)", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: { "node_modules/foo": { version: "1.0.0" } },
    });
    let fetchCount = 0;
    const orig = mockFetch((url) => {
      fetchCount += 1;
      if (url.endsWith("/v1/querybatch")) {
        return new Response(JSON.stringify({ results: [{ vulns: [] }] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    try {
      const r1 = await dependencyCve.run(makeCtx(), baseManifest, "/", "desktop");
      expect(r1.status).toBe("PASS");
      expect(r1.details?.["cache_hit"]).toBe(false);
      const r2 = await dependencyCve.run(makeCtx(), baseManifest, "/", "desktop");
      expect(r2.status).toBe("PASS");
      expect(r2.details?.["cache_hit"]).toBe(true);
      // second run should not have hit the network at all
      // first run = 1 batch call (no vulns → no detail fetches)
      expect(fetchCount).toBe(1);
    } finally {
      restoreFetch(orig);
    }
  });

  it("honors suppressions via matchSuppression", async () => {
    await writeLockfile("package-lock.json", {
      lockfileVersion: 3,
      packages: { "node_modules/foo": { version: "1.0.0" } },
    });
    const orig = mockFetch((url) => {
      if (url.endsWith("/v1/querybatch")) {
        return new Response(JSON.stringify({ results: [{ vulns: [{ id: "GHSA-z" }] }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "GHSA-z", severity: [{ type: "CVSS_V3", score: "9.0" }] }), {
        status: 200,
      });
    });
    try {
      const manifest: Manifest = {
        ...baseManifest,
        suppressions: [
          {
            check_id: "dependency-cve",
            pattern: "GHSA-z",
            reason: "tracked in security ticket SEC-99 — patch coming next sprint",
          },
        ],
      };
      const result = await dependencyCve.run(makeCtx(), manifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      expect(result.suppressed_issue_count).toBe(1);
    } finally {
      restoreFetch(orig);
    }
  });

  it("respects custom lockfile_path", async () => {
    await mkdir(join(workdir, "subdir"), { recursive: true });
    await writeFile(
      join(workdir, "subdir", "custom-lock.json"),
      JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/foo": { version: "1.0.0" } } }),
      "utf8",
    );
    const orig = mockFetch(() => new Response(JSON.stringify({ results: [{ vulns: [] }] }), { status: 200 }));
    try {
      const manifest: Manifest = {
        ...baseManifest,
        expectations: { dependency_cve: { lockfile_path: "subdir/custom-lock.json" } },
      };
      const result = await dependencyCve.run(makeCtx(), manifest, "/", "desktop");
      expect(result.status).toBe("PASS");
      expect((result.details?.["lockfile_path"] as string).endsWith("subdir/custom-lock.json")).toBe(true);
    } finally {
      restoreFetch(orig);
    }
  });

  // touch vi to satisfy import unused-warning
  void vi;
});
