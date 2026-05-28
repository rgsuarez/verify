import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readDiagnosisCache, writeDiagnosisCache } from "../../../src/diagnosis/cache.js";
import type { Diagnosis } from "../../../src/diagnosis/prompt.js";

const diagnosis: Diagnosis = {
  root_cause: "test cause",
  likely_file_paths: ["a.ts"],
  suggested_fix: "test fix",
  confidence: "high",
  generated_at: new Date().toISOString(),
};

describe("diagnosis cache", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "verify-diagnosis-cache-"));
  });

  afterEach(() => {
    // tmpdir will be GC'd by OS; nothing to clean
  });

  it("round-trips a diagnosis", async () => {
    await writeDiagnosisCache("fp-1", diagnosis, dir);
    const read = await readDiagnosisCache("fp-1", 7, dir);
    expect(read?.root_cause).toBe("test cause");
    expect(read?.confidence).toBe("high");
  });

  it("returns null on cache miss", async () => {
    const read = await readDiagnosisCache("nonexistent", 7, dir);
    expect(read).toBeNull();
  });

  it("expires entries past TTL", async () => {
    const old = {
      fingerprint: "fp-2",
      generated_at: new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString(),
      diagnosis,
    };
    await writeFile(join(dir, "fp-2.json"), JSON.stringify(old) + "\n");
    const read = await readDiagnosisCache("fp-2", 7, dir);
    expect(read).toBeNull();
  });

  it("returns null on corrupted cache file (treats as miss, never throws)", async () => {
    await writeFile(join(dir, "fp-3.json"), "{ broken json");
    const read = await readDiagnosisCache("fp-3", 7, dir);
    expect(read).toBeNull();
  });

  // v0.17.1 — cost_usd is per-deploy attribution data, not a forensic
  // property of the diagnosis. Persisting it would conflate first-write
  // cost with this-deploy cost on subsequent cache hits.
  it("strips cost_usd on write — cached diagnosis has no cost", async () => {
    const withCost: Diagnosis = { ...diagnosis, cost_usd: 0.42 };
    await writeDiagnosisCache("fp-cost", withCost, dir);
    const read = await readDiagnosisCache("fp-cost", 7, dir);
    expect(read).not.toBeNull();
    expect(read?.root_cause).toBe("test cause");
    expect(read?.cost_usd).toBeUndefined();
  });
});
