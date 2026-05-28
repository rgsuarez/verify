/**
 * Infrastructure-retry wrapper.
 *
 * Distinguishes "the network / origin / DNS flaked" from "the assertion
 * failed." Only infrastructure failures get retried; assertion failures
 * propagate immediately. This is the ONLY retry in verify — we do not ship
 * a general retry framework because "flaky sites are bugs, not features."
 *
 * Scope:
 *   - Playwright navigation net:: errors
 *   - Playwright goto timeout (initial navigation only)
 *   - fetch() network errors (TypeError with ECONN*, ENOTFOUND, etc.)
 * NOT retried:
 *   - HTTP 4xx/5xx responses (those are real responses, not infra flakes)
 *   - assertion failures inside checks
 *   - any user-raised error
 *
 * Retry budget is shared across a run via RetryBudget — caps total retries
 * across all routes, not just per-call, so a site that's broadly flaky
 * doesn't silently consume infinite retries.
 */

export interface RetryBudget {
  /** Total retries allowed across the entire run. */
  max: number;
  /** Retries consumed so far. */
  attempted: number;
  /** Retries that ultimately succeeded (call returned cleanly after at least one retry). */
  succeeded: number;
}

export function createRetryBudget(max = 8): RetryBudget {
  return { max, attempted: 0, succeeded: 0 };
}

const INFRA_ERROR_PATTERNS: RegExp[] = [
  /net::ERR_/i,
  /net::ERR_NETWORK_CHANGED/i,
  /ECONNRESET/i,
  /ECONNREFUSED/i,
  /ETIMEDOUT/i,
  /ENOTFOUND/i,
  /EAI_AGAIN/i,
  /timeout.*exceeded.*navigat/i, // Playwright nav timeout phrasing
  /failed to fetch/i, // Node built-in fetch on network failure
  /fetch failed/i,
];

/**
 * Returns true if the error is the kind we should retry (transient
 * infrastructure), false if it's the kind we should surface as-is
 * (assertion / logic failure).
 */
export function isInfraError(e: unknown): boolean {
  if (e === null || e === undefined) return false;
  const message = e instanceof Error ? e.message : String(e);
  return INFRA_ERROR_PATTERNS.some((re) => re.test(message));
}

export interface WithInfraRetryOpts {
  /** Max attempts including the initial call. Default 3 (initial + 2 retries). */
  attempts?: number;
  /** Budget counter — when exhausted, no more retries (even if attempts left). */
  budget?: RetryBudget;
  /** Human-readable label for logging. */
  label: string;
}

/**
 * Run an async operation, retrying only on infrastructure errors. Exponential
 * backoff between retries: 500ms, 1500ms (caps at 3 attempts by default).
 * Assertion errors propagate immediately; no retry, no budget consumed.
 */
export async function withInfraRetry<T>(fn: () => Promise<T>, opts: WithInfraRetryOpts): Promise<T> {
  const maxAttempts = opts.attempts ?? 3;
  const budget = opts.budget;
  let lastErr: unknown;
  let didRetry = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const result = await fn();
      if (didRetry && budget !== undefined) budget.succeeded += 1;
      return result;
    } catch (e: unknown) {
      lastErr = e;
      if (!isInfraError(e)) throw e; // assertion/logic error — propagate immediately
      if (attempt === maxAttempts) break; // out of attempts, fall through to throw
      if (budget !== undefined) {
        if (budget.attempted >= budget.max) break; // budget exhausted
        budget.attempted += 1;
      }
      didRetry = true;
      const delayMs = attempt === 1 ? 500 : 1500;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastErr;
}
