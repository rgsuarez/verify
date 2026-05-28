import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";

import { accessibility } from "../../../src/checks/accessibility.js";
import type { CheckContext } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

// Mock AxeBuilder — unit tests don't need a real browser.
// The builder's `analyze()` returns a structured axe result; we stub it to
// exercise verify's post-processing: impact-threshold handling, suppression,
// FAIL vs PASS semantics, details block.
interface AxeResult {
  violations: Array<{
    id: string;
    impact: "minor" | "moderate" | "serious" | "critical";
    help: string;
    helpUrl: string;
    nodes: Array<{ target: string[] }>;
  }>;
  passes: unknown[];
  incomplete: unknown[];
  testEngine: { version: string };
}

let currentResult: AxeResult = { violations: [], passes: [], incomplete: [], testEngine: { version: "4.11.1" } };
let nextError: Error | null = null;

vi.mock("@axe-core/playwright", () => ({
  AxeBuilder: vi.fn().mockImplementation(() => ({
    withTags(): ReturnType<typeof vi.fn> {
      return this as unknown as ReturnType<typeof vi.fn>;
    },
    disableRules(): ReturnType<typeof vi.fn> {
      return this as unknown as ReturnType<typeof vi.fn>;
    },
    analyze: (): Promise<AxeResult> => {
      if (nextError !== null) {
        const e = nextError;
        nextError = null;
        return Promise.reject(e);
      }
      return Promise.resolve(currentResult);
    },
  })),
}));

const silentLogger = createLogger({ stream: "none" });

const baseManifest: Manifest = {
  version: "1",
  project_id: "test",
  envs: { prod: { base_url: "https://x.test" } },
  routes: ["/"],
  viewports: ["desktop"],
};

function makeCtx(): CheckContext {
  return {
    page: {} as Page,
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: [],
    logger: silentLogger,
    evidenceDir: "/tmp",
    now: () => new Date("2026-04-14T10:00:00Z"),
  };
}

function setAxeResult(result: Pick<AxeResult, "violations"> & Partial<AxeResult>): void {
  currentResult = {
    passes: [],
    incomplete: [],
    testEngine: { version: "4.11.1" },
    ...result,
  };
  nextError = null;
}

function setAxeError(error: Error): void {
  nextError = error;
}

describe("check: accessibility", () => {
  it("PASS when no violations", async () => {
    setAxeResult({ violations: [] });
    const result = await accessibility.run(makeCtx(), baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(0);
  });

  it("FAIL on serious violation (default threshold)", async () => {
    setAxeResult({
      violations: [
        {
          id: "color-contrast",
          impact: "serious",
          help: "Elements must have sufficient color contrast",
          helpUrl: "https://dequeuniversity.com/rules/axe/4.11/color-contrast",
          nodes: [{ target: ["main > button"] }],
        },
      ],
    });
    const result = await accessibility.run(makeCtx(), baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("color-contrast");
    expect(result.issues[0]?.message).toContain("[serious]");
    expect(result.issues[0]?.severity).toBe("error");
  });

  it("PASS (with warnings) on moderate violations when threshold=serious", async () => {
    setAxeResult({
      violations: [
        {
          id: "landmark-one-main",
          impact: "moderate",
          help: "Page should have one main landmark",
          helpUrl: "https://example.com/rule",
          nodes: [{ target: ["body"] }],
        },
      ],
    });
    const result = await accessibility.run(makeCtx(), baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.severity).toBe("warning");
  });

  it("FAIL on moderate when threshold=moderate", async () => {
    setAxeResult({
      violations: [
        {
          id: "landmark-one-main",
          impact: "moderate",
          help: "Missing main",
          helpUrl: "https://example.com/rule",
          nodes: [{ target: ["body"] }],
        },
      ],
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { accessibility: { impact_threshold: "moderate" } },
    };
    const result = await accessibility.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.severity).toBe("error");
  });

  it("renders up to 3 selectors per violation + '(+N more)' suffix", async () => {
    setAxeResult({
      violations: [
        {
          id: "aria-required-children",
          impact: "serious",
          help: "Some ARIA roles must contain particular children",
          helpUrl: "https://example.com/rule",
          nodes: [
            { target: ["ul.a"] },
            { target: ["ul.b"] },
            { target: ["ul.c"] },
            { target: ["ul.d"] },
            { target: ["ul.e"] },
          ],
        },
      ],
    });
    const result = await accessibility.run(makeCtx(), baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.location).toContain("(+2 more)");
    expect(result.issues[0]?.location).toContain("ul.a");
    expect(result.issues[0]?.location).toContain("ul.c");
    expect(result.issues[0]?.location).not.toContain("ul.d");
  });

  it("honors suppressions", async () => {
    setAxeResult({
      violations: [
        {
          id: "color-contrast",
          impact: "serious",
          help: "Color contrast",
          helpUrl: "https://example.com/rule",
          nodes: [{ target: ["main"] }],
        },
      ],
    });
    const manifest: Manifest = {
      ...baseManifest,
      suppressions: [
        {
          check_id: "accessibility",
          pattern: "color-contrast",
          reason: "tracked in A11Y-42 — design system refresh in flight",
        },
      ],
    };
    const result = await accessibility.run(makeCtx(), manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.suppressed_issue_count).toBe(1);
  });

  it("details block includes axe version + tags + threshold", async () => {
    setAxeResult({ violations: [], testEngine: { version: "4.11.1" } });
    const result = await accessibility.run(makeCtx(), baseManifest, "/", "desktop");
    expect(result.details).toEqual(
      expect.objectContaining({
        axe_version: "4.11.1",
        threshold: "serious",
        violations_total: 0,
      }),
    );
  });

  it("ERROR when axe injection throws", async () => {
    setAxeError(new Error("axe injection blocked by CSP"));
    const result = await accessibility.run(makeCtx(), baseManifest, "/", "desktop");
    expect(result.status).toBe("ERROR");
    expect(result.issues[0]?.message).toContain("axe-core injection failed");
  });
});
