import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Append-only JSONL audit log of every Stripe charge + refund attempt
 * made by stripe-checkout-live. The reliability backbone of live mode:
 *
 *   - Every charge appended BEFORE confirmation
 *     (so a crash mid-flight leaves a recoverable record).
 *   - Every refund attempt appended after the API call returns
 *     (success or failure).
 *   - Pre-flight scan on every live run finds unrefunded entries and
 *     re-attempts them before any new charge.
 *
 * Crash-safety design:
 *   - Append-only: never rewrite, never lock.
 *   - Single-line writes via `writeFile(..., {flag:"a"})` are atomic
 *     for line lengths under PIPE_BUF (4096 bytes on macOS/Linux).
 *     Our entries are ~250 bytes → safely atomic.
 *   - If a malformed line is encountered during scan, it's skipped
 *     and a warning logged; never crashes the parser.
 *   - Rotation at 10 MB to keep recovery scans fast: archive to
 *     `charges.jsonl.{YYYY-MM-DD}.archive`.
 *
 * Path: `<cwd>/.verify-cache/stripe/charges.jsonl`
 */

export interface ChargeEntry {
  ts: string; // ISO-8601 UTC
  mode: "test" | "live";
  project: string;
  env: string;
  route: string;
  payment_intent: string;
  amount_cents: number;
  currency: string; // "usd"
  refund: string | null; // re_xxx once refunded
  refund_status: "pending" | "succeeded" | "failed" | "canceled" | "requires_action" | null;
  refund_attempted: number; // 0 = no attempt yet
  refund_failure_reason: string | null; // last error message if any
  agent_session: string; // verify run UUID
  /** Card fingerprint, for Radar whitelist guidance (live only). */
  card_fingerprint?: string | null;
}

const ROTATION_LIMIT_BYTES = 10 * 1024 * 1024;
const RELATIVE_DIR = ".verify-cache/stripe";
const FILE_NAME = "charges.jsonl";

/** Resolve the canonical audit-log file path, creating the dir if needed. */
export async function ensureAuditLogDir(cwd: string = process.cwd()): Promise<string> {
  const dir = join(cwd, RELATIVE_DIR);
  await mkdir(dir, { recursive: true });
  return join(dir, FILE_NAME);
}

/** Append a charge entry. Always called BEFORE confirmation so a crash leaves the entry recoverable. */
export async function appendCharge(entry: ChargeEntry, cwd: string = process.cwd()): Promise<void> {
  const path = await ensureAuditLogDir(cwd);
  await maybeRotate(path);
  const line = JSON.stringify(entry) + "\n";
  await writeFile(path, line, { flag: "a", encoding: "utf8" });
}

/** Append a follow-up entry for a refund attempt against an existing charge. */
export async function appendRefundResult(
  payment_intent: string,
  result: {
    refund: string | null;
    refund_status: ChargeEntry["refund_status"];
    refund_failure_reason: string | null;
    agent_session: string;
  },
  cwd: string = process.cwd(),
): Promise<void> {
  const all = await readAllEntries(cwd);
  const last = all.filter((e) => e.payment_intent === payment_intent).at(-1);
  if (last === undefined) {
    throw new Error(`appendRefundResult: no prior charge entry found for ${payment_intent}`);
  }
  const next: ChargeEntry = {
    ...last,
    ts: new Date().toISOString(),
    refund: result.refund,
    refund_status: result.refund_status,
    refund_failure_reason: result.refund_failure_reason,
    refund_attempted: last.refund_attempted + 1,
    agent_session: result.agent_session,
  };
  const path = await ensureAuditLogDir(cwd);
  await writeFile(path, JSON.stringify(next) + "\n", { flag: "a", encoding: "utf8" });
}

/** Read every entry. Malformed lines are skipped silently. */
export async function readAllEntries(cwd: string = process.cwd()): Promise<ChargeEntry[]> {
  const path = join(cwd, RELATIVE_DIR, FILE_NAME);
  if (!existsSync(path)) return [];
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const out: ChargeEntry[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = JSON.parse(trimmed) as ChargeEntry;
      if (typeof parsed.payment_intent === "string" && typeof parsed.amount_cents === "number") {
        out.push(parsed);
      }
    } catch {
      // Skip malformed lines (incomplete write, etc.)
    }
  }
  return out;
}

/**
 * Find charges whose latest record shows refund: null AND refund_attempted < maxAttempts.
 * Each PaymentIntent appears at most once in the result (the latest record).
 */
export async function findUnrefunded(maxAttempts: number = 3, cwd: string = process.cwd()): Promise<ChargeEntry[]> {
  const all = await readAllEntries(cwd);
  const latestByPi = new Map<string, ChargeEntry>();
  for (const e of all) {
    latestByPi.set(e.payment_intent, e); // last write wins
  }
  return Array.from(latestByPi.values()).filter(
    (e) => e.refund === null && e.refund_attempted < maxAttempts && e.mode === "live",
  );
}

/**
 * Most recent INITIAL CHARGE for (project, env, route). null if none.
 *
 * Filters to entries with refund_attempted === 0 — those are the charge-creation
 * entries (appendCharge always writes refund_attempted: 0). Refund-update entries
 * appended by appendRefundResult have refund_attempted ≥ 1 and would otherwise
 * pollute the rate-limit timestamp with the moment of the refund retry.
 *
 * Used for rate-limit enforcement; refund state doesn't gate the rate limit
 * (the goal is to limit charging frequency, not refund frequency).
 */
export async function lastSuccessfulChargeForRoute(
  project: string,
  env: string,
  route: string,
  cwd: string = process.cwd(),
): Promise<ChargeEntry | null> {
  const all = await readAllEntries(cwd);
  const matches = all.filter(
    (e) => e.project === project && e.env === env && e.route === route && e.mode === "live" && e.refund_attempted === 0, // initial-charge entries only
  );
  return matches.at(-1) ?? null;
}

async function maybeRotate(path: string): Promise<void> {
  let st;
  try {
    st = await stat(path);
  } catch {
    return; // file doesn't exist yet
  }
  if (st.size < ROTATION_LIMIT_BYTES) return;
  const date = new Date().toISOString().slice(0, 10);
  const archived = `${path}.${date}.archive`;
  await mkdir(dirname(archived), { recursive: true });
  // If today's archive already exists (rare; >10 MB written in a single day), suffix with timestamp.
  let target = archived;
  if (existsSync(target)) target = `${path}.${new Date().toISOString().replace(/[:.]/g, "-")}.archive`;
  await rename(path, target);
}
