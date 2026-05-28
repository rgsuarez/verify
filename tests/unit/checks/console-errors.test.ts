import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { consoleErrors } from "../../../src/checks/console-errors.js";
import type { CheckContext, ConsoleEvent } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

let evidenceDir: string;
beforeEach(async () => {
  evidenceDir = await mkdtemp(join(tmpdir(), "verify-test-"));
});
afterEach(async () => {
  await rm(evidenceDir, { recursive: true, force: true });
});

function makeCtx(opts: {
  events?: ConsoleEvent[];
  firstInteractionAt?: number | null;
  browser?: "chromium" | "firefox" | "webkit";
}): CheckContext {
  return {
    page: {} as CheckContext["page"],
    consoleMessages: [],
    consoleEvents: opts.events ?? [],
    networkEvents: [],
    logger: silentLogger,
    evidenceDir,
    firstInteractionAt: opts.firstInteractionAt ?? null,
    markInteraction: () => {},
    ...(opts.browser !== undefined ? { browser: opts.browser } : {}),
    now: () => new Date("2026-04-24T01:50:55.872Z"),
  };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "my-app",
  envs: { prod_portal: { base_url: "https://app.example.com" } },
  routes: ["/agreements"],
  viewports: ["desktop"],
};

function pageerror(text: string, opts: { stack?: string; name?: string; timestamp_ms?: number } = {}): ConsoleEvent {
  return {
    kind: "pageerror",
    type: "error",
    text,
    timestamp_ms: opts.timestamp_ms ?? 100,
    ...(opts.name !== undefined ? { name: opts.name } : {}),
    ...(opts.stack !== undefined ? { stack: opts.stack } : {}),
  };
}

function consoleErr(text: string, timestamp_ms = 100): ConsoleEvent {
  return { kind: "console", type: "error", text, timestamp_ms };
}

function consoleWarn(text: string, timestamp_ms = 100): ConsoleEvent {
  return { kind: "console", type: "warning", text, timestamp_ms };
}

function crash(timestamp_ms = 100): ConsoleEvent {
  return { kind: "crash", type: "error", text: "renderer process crashed", name: "RendererCrash", timestamp_ms };
}

describe("console-errors v0.14 — basic capture", () => {
  it("PASSes when consoleEvents is empty", async () => {
    const ctx = makeCtx({});
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toEqual([]);
  });

  it("FAILs on a single pageerror at mount stage with default tier P0", async () => {
    const stack = `TypeError: Cannot read properties of undefined (reading 'slice')
    at AgreementCard (https://app.example.com/assets/chunk-ABC.js:1:14)`;
    const ctx = makeCtx({
      events: [
        pageerror("TypeError: Cannot read properties of undefined (reading 'slice')", {
          name: "TypeError",
          stack,
        }),
      ],
    });
    const result = await consoleErrors.run(ctx, baseManifest, "/agreements", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.tier).toBe("P0");
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      route: "/agreements",
      viewport: "desktop",
      stage: "mount",
      name: "TypeError",
      severity: "error",
    });
    expect(result.issues[0]?.stack_raw).toContain("TypeError");
  });

  it("FAILs on console.error", async () => {
    const ctx = makeCtx({ events: [consoleErr("Uncaught Error in handler")] });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toBe("Uncaught Error in handler");
  });

  it("FAILs on renderer crash with name=RendererCrash and stage=mount", async () => {
    const ctx = makeCtx({ events: [crash(2500)] });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.tier).toBe("P0");
    expect(result.issues[0]?.name).toBe("RendererCrash");
    expect(result.issues[0]?.stage).toBe("mount");
  });

  it("classifies console.warning as 'warning' stage with default tier P2", async () => {
    const ctx = makeCtx({ events: [consoleWarn("deprecation: foo")] });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.tier).toBe("P2");
    expect(result.issues[0]?.severity).toBe("warning");
    expect(result.issues[0]?.stage).toBe("warning");
  });

  it("ignores console.log / console.info / non-error console events", async () => {
    const ctx = makeCtx({
      events: [
        { kind: "console", type: "log", text: "hello", timestamp_ms: 100 },
        { kind: "console", type: "info", text: "info-y", timestamp_ms: 100 },
        { kind: "console", type: "debug", text: "debug-y", timestamp_ms: 100 },
      ],
    });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });
});

describe("console-errors v0.14 — stage classification", () => {
  it("event before firstInteractionAt → mount", async () => {
    const ctx = makeCtx({
      events: [pageerror("oops", { timestamp_ms: 50 })],
      firstInteractionAt: 1000,
    });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.issues[0]?.stage).toBe("mount");
    expect(result.tier).toBe("P0");
  });

  it("event at-or-after firstInteractionAt → interaction", async () => {
    const ctx = makeCtx({
      events: [pageerror("oops", { timestamp_ms: 1500 })],
      firstInteractionAt: 1000,
    });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.issues[0]?.stage).toBe("interaction");
    expect(result.tier).toBe("P1");
  });

  it("multiple events: worst-of tier wins (P0 mount + P1 interaction → result P0)", async () => {
    const ctx = makeCtx({
      events: [
        pageerror("mount-error", { timestamp_ms: 50 }),
        pageerror("interaction-error", { timestamp_ms: 1500 }),
      ],
      firstInteractionAt: 1000,
    });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.tier).toBe("P0");
    expect(result.issues).toHaveLength(2);
  });

  it("when firstInteractionAt is null, all events are mount", async () => {
    const ctx = makeCtx({
      events: [pageerror("e1", { timestamp_ms: 100 }), pageerror("e2", { timestamp_ms: 5000 })],
      firstInteractionAt: null,
    });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.issues.every((i) => i.stage === "mount")).toBe(true);
    expect(result.tier).toBe("P0");
  });
});

describe("console-errors v0.14 — allowlist + suppressions", () => {
  it("allowlist entry with reason matches and suppresses (counted, not failed)", async () => {
    const ctx = makeCtx({ events: [pageerror("ResizeObserver loop limit exceeded")] });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        console_errors: {
          allowlist: [
            {
              pattern: "ResizeObserver loop limit",
              reason: "Chromium false-positive on resize during initial paint",
            },
          ],
        },
      },
    };
    const result = await consoleErrors.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.suppressed_issue_count).toBe(1);
  });

  it("allowlist supports /regex/ patterns", async () => {
    const ctx = makeCtx({
      events: [pageerror("blocked-by-cors: pixel.example.com"), pageerror("real bug here")],
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        console_errors: {
          allowlist: [
            {
              pattern: "/blocked-by-cors:.*pixel\\.example\\.com/",
              reason: "consumer intentionally blocks pixel via uBO",
            },
          ],
        },
      },
    };
    const result = await consoleErrors.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.message).toBe("real bug here");
    expect(result.suppressed_issue_count).toBe(1);
  });

  it("expired allowlist entry is ignored (issue surfaces as FAIL)", async () => {
    const ctx = makeCtx({ events: [pageerror("known noise")] });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        console_errors: {
          allowlist: [
            {
              pattern: "known noise",
              reason: "expired allowlist entry should be ignored",
              expires: "2024-01-01",
            },
          ],
        },
      },
    };
    const result = await consoleErrors.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues).toHaveLength(1);
  });

  it("manifest.suppressions[] still works alongside expectation allowlist", async () => {
    const ctx = makeCtx({
      events: [pageerror("legacy noise"), pageerror("expectation noise"), pageerror("real bug")],
    });
    const manifest: Manifest = {
      ...baseManifest,
      suppressions: [
        { check_id: "console-errors", pattern: "legacy noise", reason: "legacy suppression entry — keep working" },
      ],
      expectations: {
        console_errors: {
          allowlist: [{ pattern: "expectation noise", reason: "new allowlist entry — should also work" }],
        },
      },
    };
    const result = await consoleErrors.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.message).toBe("real bug");
    expect(result.suppressed_issue_count).toBe(2);
  });
});

describe("console-errors v0.14 — config knobs", () => {
  it("enabled: false → SKIP", async () => {
    const ctx = makeCtx({ events: [pageerror("would normally fail")] });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { console_errors: { enabled: false } },
    };
    const result = await consoleErrors.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("custom tier_by_stage overrides defaults", async () => {
    const ctx = makeCtx({ events: [pageerror("e", { timestamp_ms: 50 })], firstInteractionAt: null });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { console_errors: { tier_by_stage: { mount: "P3", interaction: "P3", warning: "P4" } } },
    };
    const result = await consoleErrors.run(ctx, manifest, "/", "desktop");
    expect(result.tier).toBe("P3");
  });

  it("max_frames truncates the captured stack", async () => {
    const longStack = ["TypeError: x"]
      .concat(Array.from({ length: 100 }, (_, i) => `    at fn${i} (https://x.test/a.js:${i}:1)`))
      .join("\n");
    const ctx = makeCtx({ events: [pageerror("TypeError: x", { stack: longStack })] });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { console_errors: { source_map_resolve: false, max_frames: 10 } },
    };
    const result = await consoleErrors.run(ctx, manifest, "/", "desktop");
    expect(result.issues[0]?.stack).toHaveLength(10);
  });

  it("source_map_resolve: false skips network fetch and stamps source_mapped=false", async () => {
    const ctx = makeCtx({
      events: [pageerror("e", { stack: `Error\n    at f (https://x.test/main.js:1:1)` })],
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { console_errors: { source_map_resolve: false } },
    };
    const result = await consoleErrors.run(ctx, manifest, "/", "desktop");
    expect(result.issues[0]?.stack?.[0]).toMatchObject({
      file: "https://x.test/main.js",
      line: 1,
      source_mapped: false,
    });
  });

  it("capture_renderer_crash: false makes crash events ignored", async () => {
    const ctx = makeCtx({ events: [crash()] });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { console_errors: { capture_renderer_crash: false } },
    };
    const result = await consoleErrors.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
  });
});

describe("console-errors v0.14 — evidence", () => {
  it("writes errors_sidecar JSON when issues exist", async () => {
    const ctx = makeCtx({
      events: [pageerror("oops", { name: "TypeError", timestamp_ms: 250 })],
    });
    const result = await consoleErrors.run(ctx, baseManifest, "/agreements", "desktop");
    expect(result.evidence.errors_sidecar).toBeDefined();
    const sidecar = JSON.parse(await readFile(result.evidence.errors_sidecar!, "utf8")) as {
      errors: Array<{ issue_index: number; timestamp_ms: number; route: string; viewport: string; kind: string }>;
    };
    expect(sidecar.errors).toHaveLength(1);
    expect(sidecar.errors[0]).toMatchObject({
      issue_index: 0,
      timestamp_ms: 250,
      route: "/agreements",
      viewport: "desktop",
      kind: "pageerror",
    });
  });

  it("does NOT write a sidecar when there are no issues (PASS)", async () => {
    const ctx = makeCtx({});
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.evidence.errors_sidecar).toBeUndefined();
  });

  it("populates result.details.errors[] structurally for diagnosis input", async () => {
    const ctx = makeCtx({ events: [pageerror("err1"), pageerror("err2")] });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    const details = result.details as { errors: Array<{ issue_index: number }> } | undefined;
    expect(details?.errors).toHaveLength(2);
    expect(details?.errors[0]?.issue_index).toBe(0);
    expect(details?.errors[1]?.issue_index).toBe(1);
  });

  it("issue carries top-of-stack as `location` for briefing layer", async () => {
    const stack = `Error\n    at f (https://x.test/main.js:42:7)`;
    const ctx = makeCtx({ events: [pageerror("e", { stack })] });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { console_errors: { source_map_resolve: false } },
    };
    const result = await consoleErrors.run(ctx, manifest, "/", "desktop");
    expect(result.issues[0]?.location).toBe("https://x.test/main.js:42:7");
  });
});

describe("console-errors v0.14 — multi-browser tagging", () => {
  it("tags issue.browser when ctx.browser is set", async () => {
    const ctx = makeCtx({ events: [pageerror("oops")], browser: "webkit" });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.issues[0]?.browser).toBe("webkit");
  });

  it("does NOT tag issue.browser when ctx.browser is absent (single-browser run)", async () => {
    const ctx = makeCtx({ events: [pageerror("oops")] });
    const result = await consoleErrors.run(ctx, baseManifest, "/", "desktop");
    expect(result.issues[0]?.browser).toBeUndefined();
  });
});

describe("console-errors - real-world mount-time TypeError replay (regression gate)", () => {
  it("captures the incident shape: TypeError on /agreements during mount with stack pointing to AgreementCard", async () => {
    // The literal stack you would see from a real-world /agreements crash
    // (assuming source maps are NOT served in this fixture). With real .map served,
    // source-map resolution would map chunk-ABC.js back to AgreementCard.tsx:47:14;
    // that path is covered in the source-map.test.ts suite.
    const stack = `TypeError: Cannot read properties of undefined (reading 'slice')
    at AgreementCard (https://app.example.com/assets/chunk-ABC.js:1:14)
    at Agreements (https://app.example.com/assets/chunk-ABC.js:1:200)`;
    const ctx = makeCtx({
      events: [
        pageerror("TypeError: Cannot read properties of undefined (reading 'slice')", {
          name: "TypeError",
          stack,
          timestamp_ms: 4823,
        }),
      ],
      firstInteractionAt: null,
      browser: "chromium",
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { console_errors: { source_map_resolve: false } },
    };
    const result = await consoleErrors.run(ctx, manifest, "/agreements", "desktop");

    expect(result.status).toBe("FAIL");
    expect(result.tier).toBe("P0");
    expect(result.issues).toHaveLength(1);
    const issue = result.issues[0]!;
    expect(issue.route).toBe("/agreements");
    expect(issue.stage).toBe("mount");
    expect(issue.name).toBe("TypeError");
    expect(issue.message).toContain("'slice'");
    expect(issue.browser).toBe("chromium");
    expect(issue.stack?.[0]?.function).toBe("AgreementCard");
    expect(issue.location).toContain("chunk-ABC.js");
    expect(result.evidence.errors_sidecar).toBeDefined();
  });
});
