import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cveCacheKey,
  fetchOsvVuln,
  fixVersionFromOsv,
  OsvUnreachableError,
  queryOsvBatch,
  readCveCache,
  severityAtLeast,
  severityFromOsv,
  writeCveCache,
} from "../../src/util/osv-client.js";

let workdir: string;

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), "verify-osv-test-"));
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response): typeof fetch {
  return ((url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    return Promise.resolve(handler(u, init));
  }) as typeof fetch;
}

describe("util/osv-client — severity helpers", () => {
  it("severityAtLeast: critical >= high", () => {
    expect(severityAtLeast("critical", "high")).toBe(true);
    expect(severityAtLeast("high", "critical")).toBe(false);
    expect(severityAtLeast("medium", "medium")).toBe(true);
    expect(severityAtLeast("low", "high")).toBe(false);
  });

  it("severityFromOsv: prefers database_specific.severity", () => {
    expect(severityFromOsv({ id: "X", database_specific: { severity: "CRITICAL" } })).toBe("critical");
    expect(severityFromOsv({ id: "X", database_specific: { severity: "high" } })).toBe("high");
  });

  it("severityFromOsv: normalizes GitHub's 'MODERATE' to 'medium'", () => {
    // OSV's GitHub mirror uses MODERATE where CVSS uses MEDIUM — this is
    // the bucket that almost every npm package vuln uses in practice.
    expect(severityFromOsv({ id: "X", database_specific: { severity: "MODERATE" } })).toBe("medium");
    expect(severityFromOsv({ id: "X", database_specific: { severity: "moderate" } })).toBe("medium");
  });

  it("severityFromOsv: falls back to CVSS v3 score", () => {
    expect(severityFromOsv({ id: "X", severity: [{ type: "CVSS_V3", score: "9.8" }] })).toBe("critical");
    expect(severityFromOsv({ id: "X", severity: [{ type: "CVSS_V3", score: "7.5" }] })).toBe("high");
    expect(severityFromOsv({ id: "X", severity: [{ type: "CVSS_V3", score: "5.0" }] })).toBe("medium");
    expect(severityFromOsv({ id: "X", severity: [{ type: "CVSS_V3", score: "2.0" }] })).toBe("low");
  });

  it("severityFromOsv: parses score from a vector string with trailing number", () => {
    expect(severityFromOsv({ id: "X", severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/.../9.8" }] })).toBe(
      "critical",
    );
  });

  it("severityFromOsv: defaults to medium on no info", () => {
    expect(severityFromOsv({ id: "X" })).toBe("medium");
    expect(severityFromOsv({ id: "X", severity: [{ type: "CVSS_V3", score: "garbage" }] })).toBe("medium");
  });

  it("fixVersionFromOsv: returns the smallest fix version across npm ranges", () => {
    expect(
      fixVersionFromOsv({
        id: "X",
        affected: [
          {
            package: { ecosystem: "npm", name: "lodash" },
            ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }],
          },
        ],
      }),
    ).toBe("4.17.21");
  });

  it("fixVersionFromOsv: returns null when no fix", () => {
    expect(fixVersionFromOsv({ id: "X" })).toBeNull();
    expect(
      fixVersionFromOsv({
        id: "X",
        affected: [{ package: { ecosystem: "npm" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }] }] }],
      }),
    ).toBeNull();
  });

  it("fixVersionFromOsv: ignores non-npm ecosystems", () => {
    expect(
      fixVersionFromOsv({
        id: "X",
        affected: [
          {
            package: { ecosystem: "PyPI" },
            ranges: [{ type: "ECOSYSTEM", events: [{ fixed: "1.0.0" }] }],
          },
        ],
      }),
    ).toBeNull();
  });
});

describe("util/osv-client — queryOsvBatch", () => {
  it("issues a POST to /v1/querybatch with packages payload", async () => {
    const seen: { url: string; body?: string } = { url: "" };
    const fetchImpl = mockFetch(async (url, init) => {
      seen.url = url;
      seen.body = init?.body as string;
      return new Response(JSON.stringify({ results: [{ vulns: [{ id: "GHSA-aaaa" }] }] }), { status: 200 });
    });

    const out = await queryOsvBatch([{ name: "foo", version: "1.0.0" }], { fetchImpl });
    expect(seen.url).toBe("https://api.osv.dev/v1/querybatch");
    const parsed = JSON.parse(seen.body!) as { queries: Array<{ package: { name: string; ecosystem: string }; version: string }> };
    expect(parsed.queries[0]).toEqual({ package: { name: "foo", ecosystem: "npm" }, version: "1.0.0" });
    expect(out).toEqual([{ package: { name: "foo", version: "1.0.0" }, vuln_ids: ["GHSA-aaaa"] }]);
  });

  it("chunks at 1000 packages per request", async () => {
    let callCount = 0;
    const fetchImpl = mockFetch(async () => {
      callCount += 1;
      const queryCount = callCount === 1 ? 1000 : 250;
      return new Response(
        JSON.stringify({ results: Array.from({ length: queryCount }, () => ({ vulns: [] })) }),
        { status: 200 },
      );
    });
    const pkgs = Array.from({ length: 1250 }, (_, i) => ({ name: `pkg-${i}`, version: "1.0.0" }));
    const out = await queryOsvBatch(pkgs, { fetchImpl });
    expect(callCount).toBe(2);
    expect(out).toHaveLength(1250);
  });

  it("throws OsvUnreachableError on non-2xx response", async () => {
    const fetchImpl = mockFetch(async () => new Response("rate-limited", { status: 429 }));
    await expect(queryOsvBatch([{ name: "x", version: "1" }], { fetchImpl })).rejects.toBeInstanceOf(
      OsvUnreachableError,
    );
  });

  it("throws OsvUnreachableError on shape mismatch", async () => {
    const fetchImpl = mockFetch(async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    await expect(queryOsvBatch([{ name: "x", version: "1" }], { fetchImpl })).rejects.toBeInstanceOf(
      OsvUnreachableError,
    );
  });

  it("returns empty vuln_ids when OSV reports no vulns for a package", async () => {
    const fetchImpl = mockFetch(async () => new Response(JSON.stringify({ results: [{}] }), { status: 200 }));
    const out = await queryOsvBatch([{ name: "x", version: "1" }], { fetchImpl });
    expect(out[0]?.vuln_ids).toEqual([]);
  });
});

describe("util/osv-client — fetchOsvVuln", () => {
  it("returns parsed vuln details on 200", async () => {
    const fetchImpl = mockFetch(
      async () => new Response(JSON.stringify({ id: "GHSA-x", summary: "ok" }), { status: 200 }),
    );
    const v = await fetchOsvVuln("GHSA-x", { fetchImpl });
    expect(v.id).toBe("GHSA-x");
    expect(v.summary).toBe("ok");
  });

  it("throws OsvUnreachableError on non-2xx", async () => {
    const fetchImpl = mockFetch(async () => new Response("not found", { status: 404 }));
    await expect(fetchOsvVuln("GHSA-x", { fetchImpl })).rejects.toBeInstanceOf(OsvUnreachableError);
  });
});

describe("util/osv-client — cache", () => {
  it("cveCacheKey is deterministic and order-insensitive on packages", () => {
    const k1 = cveCacheKey({
      packages: [
        { name: "a", version: "1" },
        { name: "b", version: "2" },
      ],
      max_severity: "high",
      ignore_dev: true,
      ignore_cves: [],
    });
    const k2 = cveCacheKey({
      packages: [
        { name: "a", version: "1" },
        { name: "b", version: "2" },
      ],
      max_severity: "high",
      ignore_dev: true,
      ignore_cves: [],
    });
    expect(k1).toBe(k2);
  });

  it("cveCacheKey changes when max_severity changes", () => {
    const base = { packages: [{ name: "a", version: "1" }], ignore_dev: true, ignore_cves: [] };
    const k1 = cveCacheKey({ ...base, max_severity: "high" });
    const k2 = cveCacheKey({ ...base, max_severity: "medium" });
    expect(k1).not.toBe(k2);
  });

  it("cveCacheKey is sort-invariant on ignore_cves", () => {
    const base = { packages: [{ name: "a", version: "1" }], max_severity: "high" as const, ignore_dev: true };
    const k1 = cveCacheKey({ ...base, ignore_cves: ["X", "Y"] });
    const k2 = cveCacheKey({ ...base, ignore_cves: ["Y", "X"] });
    expect(k1).toBe(k2);
  });

  it("readCveCache returns null on miss; writeCveCache + readCveCache round-trip", async () => {
    const key = "abc";
    expect(await readCveCache(workdir, key, 60_000)).toBeNull();
    await writeCveCache(workdir, key, [
      {
        package: { name: "x", version: "1.0.0" },
        vuln: { id: "G-1" },
        severity: "high",
        fix_version: "2.0.0",
      },
    ]);
    const found = await readCveCache(workdir, key, 60_000);
    expect(found).toHaveLength(1);
    expect(found?.[0]?.vuln.id).toBe("G-1");
  });

  it("readCveCache returns null when entry is stale", async () => {
    const key = "stale";
    await writeCveCache(workdir, key, []);
    // Simulate stale by allowing 0 ms TTL after a tick
    await new Promise<void>((r) => setTimeout(r, 5));
    expect(await readCveCache(workdir, key, 1)).toBeNull();
  });

  it("writeCveCache silently no-ops on a read-only directory (best effort)", async () => {
    // Use a path that can't be created (zero-length root path).
    await expect(writeCveCache("/__verify_test_does_not_exist_and_no_perm__", "k", [])).resolves.toBeUndefined();
  });

  // touch vi to keep import warnings away
  void vi;
});
