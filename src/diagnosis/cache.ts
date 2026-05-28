import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Diagnosis } from "./prompt.js";
import { expanduser } from "../util/expanduser.js";

const DEFAULT_DIR = expanduser("~/.verify/diagnosis-cache");
const DEFAULT_TTL_DAYS = 7;

export interface CacheEntry {
  fingerprint: string;
  generated_at: string;
  diagnosis: Diagnosis;
}

/**
 * Read a diagnosis from disk if present and fresh; return null otherwise.
 * Stale entries are silently ignored (treated as cache miss). I/O errors
 * are also treated as miss — cache is best-effort, never fatal.
 */
export async function readDiagnosisCache(
  fingerprint: string,
  ttlDays: number = DEFAULT_TTL_DAYS,
  dir: string = DEFAULT_DIR,
): Promise<Diagnosis | null> {
  const path = join(dir, `${fingerprint}.json`);
  try {
    const raw = await readFile(path, "utf8");
    const entry = JSON.parse(raw) as CacheEntry;
    if (entry.fingerprint !== fingerprint) return null;
    const age = Date.now() - new Date(entry.generated_at).getTime();
    if (age > ttlDays * 24 * 3_600 * 1000) return null;
    return entry.diagnosis;
  } catch {
    return null;
  }
}

/**
 * Write a diagnosis to the cache. Best-effort: I/O failure is logged by
 * caller if desired; this function never throws.
 *
 * `cost_usd` is stripped before persistence (v0.17.1+). Cost is attribution
 * data tied to THIS run's Anthropic spend — caching it would conflate
 * first-write cost with this-deploy cost. Cache hits must report no cost
 * for this deploy; the orchestrator sums only fresh costs.
 */
export async function writeDiagnosisCache(
  fingerprint: string,
  diagnosis: Diagnosis,
  dir: string = DEFAULT_DIR,
): Promise<void> {
  const path = join(dir, `${fingerprint}.json`);
  const { cost_usd: _stripped, ...persisted } = diagnosis;
  void _stripped;
  const entry: CacheEntry = {
    fingerprint,
    generated_at: diagnosis.generated_at ?? new Date().toISOString(),
    diagnosis: persisted,
  };
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(entry, null, 2) + "\n", "utf8");
  } catch {
    // never let cache writes break the run
  }
}
