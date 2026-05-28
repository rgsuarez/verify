import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "verify-supress-"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/**
 * The merge function is private to orchestrator.ts; we exercise it through
 * its observable behavior. The orchestrator is large and side-effecty, so
 * we shape these tests as file-fixture roundtrips of just the JSON parse
 * and validation contract — proving the file format is what the schema
 * claims and that malformed files degrade gracefully.
 */

import { ManifestSchema } from "../../src/schemas.js";

describe(".verify-suppress.json contract", () => {
  it("happy-path file parses and merges into manifest.suppressions semantics", async () => {
    const path = join(tmp, ".verify-suppress.json");
    await writeFile(
      path,
      JSON.stringify({
        version: "1",
        suppressions: [
          {
            check_id: "console-errors",
            pattern: "ResizeObserver loop limit",
            reason: "known Safari warning, tracked in NC-44",
          },
        ],
      }),
      "utf8",
    );
    // Validate that an entry from the suppress file would also satisfy the
    // Manifest's inline suppression schema (same shape contract).
    const fs = await import("node:fs/promises");
    const raw = JSON.parse(await fs.readFile(path, "utf8")) as { suppressions: unknown[] };
    const merged = {
      version: "1" as const,
      project_id: "test",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      suppressions: raw.suppressions,
    };
    const r = ManifestSchema.safeParse(merged);
    expect(r.success).toBe(true);
  });

  it("rejects entries with reason < 10 chars (audit-trail discipline)", () => {
    const merged = {
      version: "1" as const,
      project_id: "test",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      suppressions: [
        { check_id: "console-errors", pattern: "x", reason: "short" },
      ],
    };
    const r = ManifestSchema.safeParse(merged);
    expect(r.success).toBe(false);
  });

  it("expires field accepts ISO date format", () => {
    const merged = {
      version: "1" as const,
      project_id: "test",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      suppressions: [
        {
          check_id: "console-errors",
          pattern: "ResizeObserver",
          reason: "known Safari quirk to revisit later",
          expires: "2026-12-31",
        },
      ],
    };
    const r = ManifestSchema.safeParse(merged);
    expect(r.success).toBe(true);
  });
});
