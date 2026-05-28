import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";

import { retireJs } from "../../../src/checks/retire-js.js";
import type { CheckContext } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import type { RetireFinding, RetireSeverity } from "../../../src/util/retire-scan.js";
import type * as RetireScanModule from "../../../src/util/retire-scan.js";
import { createLogger } from "../../../src/util/logger.js";

// Mock retire-scan — unit tests don't fetch the real DB or scan real JS.
// We exercise verify's post-processing: severity threshold, ignore_libs vs
// suppressions, script-cap, evidence emission, status semantics.

let mockFindings: RetireFinding[] = [];
let mockScansThrows: Error | null = null;
let mockRepoLoadThrows: Error | null = null;
let mockRepoSource: "cache" | "network" = "cache";
let mockRepoAgeMs = 60_000;

vi.mock("../../../src/util/retire-scan.js", async () => {
  const actual = await vi.importActual<typeof RetireScanModule>(
    "../../../src/util/retire-scan.js",
  );
  return {
    ...actual,
    loadRetireRepo: vi.fn(async () => {
      if (mockRepoLoadThrows !== null) throw mockRepoLoadThrows;
      return { repo: {}, age_ms: mockRepoAgeMs, source: mockRepoSource };
    }),
    scanScriptContent: vi.fn(() => {
      if (mockScansThrows !== null) {
        const e = mockScansThrows;
        mockScansThrows = null;
        throw e;
      }
      return mockFindings;
    }),
    getRetireDbVersion: vi.fn(() => "5.4.2"),
  };
});

const silentLogger = createLogger({ stream: "none" });

const baseManifest: Manifest = {
  version: "1",
  project_id: "test",
  envs: { prod: { base_url: "https://x.test" } },
  routes: ["/"],
  viewports: ["desktop"],
};

interface MockNetworkEvent {
  request: { resourceType: () => string; url: () => string };
  response: { status: () => number } | null;
  failed: boolean;
}

function makeScriptEvent(url: string, status = 200): MockNetworkEvent {
  return {
    request: { resourceType: () => "script", url: () => url },
    response: { status: () => status },
    failed: false,
  };
}

function makeNonScriptEvent(url: string): MockNetworkEvent {
  return {
    request: { resourceType: () => "document", url: () => url },
    response: { status: () => 200 },
    failed: false,
  };
}

function makeCtx(networkEvents: MockNetworkEvent[]): CheckContext {
  return {
    page: {
      evaluate: vi.fn(async (_fn: unknown, _url: string) => "// any script body — scanner is mocked"),
    } as unknown as Page,
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: networkEvents as unknown as CheckContext["networkEvents"],
    logger: silentLogger,
    evidenceDir: "/tmp/verify-test-evidence",
    now: () => new Date("2026-04-27T10:00:00Z"),
  };
}

function makeFinding(overrides: Partial<RetireFinding> = {}): RetireFinding {
  return {
    library: "jquery",
    version: "1.7.0",
    severity: "high" as RetireSeverity,
    cves: ["CVE-2020-11022"],
    summary: "XSS via jQuery.htmlPrefilter",
    info_urls: ["https://snyk.io/vuln/SNYK-JS-JQUERY-565129"],
    cwes: ["CWE-79"],
    ...overrides,
  };
}

function resetMockState(): void {
  mockFindings = [];
  mockScansThrows = null;
  mockRepoLoadThrows = null;
  mockRepoSource = "cache";
  mockRepoAgeMs = 60_000;
}

describe("check: retire-js", () => {
  it("SKIPs when no scripts captured", async () => {
    resetMockState();
    const result = await retireJs.run(makeCtx([]), baseManifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues).toHaveLength(0);
    expect(result.details).toMatchObject({ reason: "no scripts captured" });
  });

  it("SKIPs document/non-script network events but scans script events", async () => {
    resetMockState();
    mockFindings = [];
    const events = [
      makeNonScriptEvent("https://x.test/"),
      makeScriptEvent("https://cdn.example.com/safe.js"),
    ];
    const result = await retireJs.run(makeCtx(events), baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.details).toMatchObject({ scripts_scanned: 1 });
  });

  it("PASSes when scripts loaded but no vulnerabilities", async () => {
    resetMockState();
    mockFindings = [];
    const events = [makeScriptEvent("https://cdn.example.com/jquery-3.7.0.min.js")];
    const result = await retireJs.run(makeCtx(events), baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(0);
  });

  it("FAILs on high-severity vuln at default threshold (high)", async () => {
    resetMockState();
    mockFindings = [makeFinding({ severity: "high" })];
    const events = [makeScriptEvent("https://cdn.example.com/jquery-1.7.0.min.js")];
    const result = await retireJs.run(makeCtx(events), baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.severity).toBe("error");
    expect(result.issues[0]?.message).toContain("[high]");
    expect(result.issues[0]?.message).toContain("jquery@1.7.0");
    expect(result.issues[0]?.message).toContain("CVE-2020-11022");
  });

  it("PASSes (with warning) on medium vuln when threshold=high", async () => {
    resetMockState();
    mockFindings = [makeFinding({ severity: "medium" })];
    const events = [makeScriptEvent("https://cdn.example.com/jquery-1.7.0.min.js")];
    const result = await retireJs.run(makeCtx(events), baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.severity).toBe("warning");
  });

  it("FAILs on medium vuln when threshold=medium", async () => {
    resetMockState();
    mockFindings = [makeFinding({ severity: "medium" })];
    const events = [makeScriptEvent("https://cdn.example.com/jquery-1.7.0.min.js")];
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { retire_js: { severity_threshold: "medium" } },
    };
    const result = await retireJs.run(makeCtx(events), manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.severity).toBe("error");
  });

  it("honors suppressions[] (finding-level mute)", async () => {
    resetMockState();
    mockFindings = [makeFinding()];
    const events = [makeScriptEvent("https://cdn.example.com/jquery-1.7.0.min.js")];
    const manifest: Manifest = {
      ...baseManifest,
      suppressions: [
        {
          check_id: "retire-js",
          pattern: "CVE-2020-11022",
          reason: "tracked in SEC-42 — vendor portal pinned to 1.7.0; jQuery sanitization mitigated upstream",
        },
      ],
    };
    const result = await retireJs.run(makeCtx(events), manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.suppressed_issue_count).toBe(1);
  });

  it("honors ignore_libs[] (declarative scope-narrowing)", async () => {
    resetMockState();
    mockFindings = [makeFinding()];
    const events = [makeScriptEvent("https://cdn.example.com/jquery-1.7.0.min.js")];
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { retire_js: { ignore_libs: ["jquery@1.7.0"] } },
    };
    const result = await retireJs.run(makeCtx(events), manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.suppressed_issue_count).toBe(1);
  });

  it("caps scripts at max_scripts_per_route, sets scripts_capped", async () => {
    resetMockState();
    mockFindings = [];
    const events: MockNetworkEvent[] = Array.from({ length: 60 }, (_, i) =>
      makeScriptEvent(`https://cdn.example.com/script-${i}.js`),
    );
    const result = await retireJs.run(makeCtx(events), baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.details).toMatchObject({ scripts_scanned: 50, scripts_capped: true });
  });

  it("ERRORs when scanScriptContent throws", async () => {
    resetMockState();
    mockFindings = [];
    mockScansThrows = new Error("repo shape mismatch — internal");
    const events = [makeScriptEvent("https://cdn.example.com/jquery-1.7.0.min.js")];
    const result = await retireJs.run(makeCtx(events), baseManifest, "/", "desktop");
    expect(result.status).toBe("ERROR");
    expect(result.issues[0]?.message).toContain("retire.js scan threw");
  });

  it("SKIPs when retire DB is unavailable (transient — not consumer's fault)", async () => {
    resetMockState();
    const { RetireRepoUnavailableError } = await import("../../../src/util/retire-scan.js");
    mockRepoLoadThrows = new RetireRepoUnavailableError("HTTP 503 Service Unavailable");
    const events = [makeScriptEvent("https://cdn.example.com/jquery.js")];
    const result = await retireJs.run(makeCtx(events), baseManifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues[0]?.severity).toBe("warning");
    expect(result.issues[0]?.message).toContain("retire.js DB unavailable");
    expect(result.details).toMatchObject({ reason: "db_unavailable" });
  });

  it("SKIPs when retire_js.enabled is false", async () => {
    resetMockState();
    const events = [makeScriptEvent("https://cdn.example.com/jquery-1.7.0.min.js")];
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { retire_js: { enabled: false } },
    };
    const result = await retireJs.run(makeCtx(events), manifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues).toHaveLength(0);
  });

  it("details block includes retire_version + scripts_scanned + threshold + repo source", async () => {
    resetMockState();
    mockFindings = [];
    mockRepoSource = "network";
    mockRepoAgeMs = 0;
    const events = [makeScriptEvent("https://cdn.example.com/jquery-3.7.0.min.js")];
    const result = await retireJs.run(makeCtx(events), baseManifest, "/", "desktop");
    expect(result.details).toMatchObject({
      retire_version: "5.4.2",
      scripts_scanned: 1,
      scripts_capped: false,
      threshold: "high",
      repo_source: "network",
      repo_age_ms: 0,
    });
  });
});
