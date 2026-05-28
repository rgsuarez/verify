import type { ConsoleMessage, Page, Request, Response } from "playwright";

import type { BrowserEngine, CheckResult, CheckStatus, Issue, Manifest, Tier, Viewport } from "../schemas.js";
import type { Logger } from "../util/logger.js";
import type { RetryBudget } from "../util/retry.js";

export interface NetworkEvent {
  request: Request;
  response: Response | null;
  failed: boolean;
}

/**
 * v0.14.0 — unified browser-event stream consumed by console-errors v2 and
 * any future check that needs structured access to console / pageerror /
 * renderer-crash data. Each event carries a `timestamp_ms` relative to the
 * route capture's navigation start, which lets console-errors classify each
 * issue by `stage` (mount = before firstInteractionAt; interaction = after).
 *
 * The legacy `ctx.consoleMessages: ConsoleMessage[]` array stays populated
 * for back-compat with existing checks; new checks should prefer
 * `ctx.consoleEvents`.
 */
export interface ConsoleEvent {
  /** Origin of the event. */
  kind: "console" | "pageerror" | "crash";
  /** Playwright console type ('log', 'error', 'warning', ...) or 'error' for pageerror/crash. */
  type: string;
  /** Human-readable message text. */
  text: string;
  /** Error constructor name (e.g., 'TypeError'). Present for pageerror; 'RendererCrash' for crash. */
  name?: string;
  /** Raw stack string when available (always for pageerror; sometimes for console.error if logged with an Error). */
  stack?: string;
  /** Source location for `console` kind events (Playwright provides url/line/column). */
  location?: { url: string; lineNumber: number; columnNumber: number };
  /** Milliseconds since route capture started (i.e., since `captureRoute()` invocation). */
  timestamp_ms: number;
}

export interface CheckContext {
  page: Page;
  consoleMessages: ConsoleMessage[];
  /**
   * v0.14.0 — structured event stream. Strict superset of `consoleMessages`
   * in information content. Mutated by Playwright event handlers in
   * BrowserPool.captureRoute.
   */
  consoleEvents: ConsoleEvent[];
  networkEvents: NetworkEvent[];
  logger: Logger;
  evidenceDir: string;
  /** Browser engine the page is running on. Absent = chromium (back-compat). */
  browser?: BrowserEngine;
  /** Shared retry budget. Checks that do their own HTTP should route through withInfraRetry with this budget. */
  retryBudget?: RetryBudget;
  /**
   * Authorize side-effecting checks (currently: stripe-checkout-live) to
   * make real changes (charges, refunds). Set only when the operator passed
   * --allow-live-payments at runtime. Side-effecting checks MUST refuse to
   * proceed when this is unset.
   */
  allowLivePayments?: boolean;
  /**
   * v0.14.0 — `null` when no scripted interaction has happened yet. Set to
   * the current `timestamp_ms` (relative to capture start) the first time a
   * check calls `markInteraction()`. console-errors uses this to classify
   * each event as `mount` (before) or `interaction` (after).
   */
  firstInteractionAt: number | null;
  /**
   * v0.14.0 — call from any check that performs a scripted action (click,
   * fill, submit). Idempotent: only the first call sets `firstInteractionAt`.
   * Subsequent calls are no-ops.
   */
  markInteraction(): void;
  now(): Date;
}

/**
 * Business-impact tier each check declares at authoring time.
 *
 * P0 — Revenue blocker: site/checkout/auth broken, wrong canonical host,
 *      mixed content on payment page, unrendered template tokens in prod.
 * P1 — Crawl/index blocker OR tracking-dead: robots 403, sitewide 5xx, CSP
 *      breaking scripts, GA4/Ads tag missing, forbidden brand leak.
 * P2 — SEO compound loss: missing canonicals, duplicate titles, missing
 *      meta descriptions, malformed JSON-LD, missing required text.
 * P3 — Hygiene: broken links on non-primary routes, small a11y gaps.
 * P4 — Cosmetic: single missing asset, non-blocking warnings.
 *
 * Consumers can override per-check via manifest (Phase B). CLI
 * `--fail-on-tier P1` gates exit code 1 to that tier or higher.
 */
export interface Check {
  id: string;
  /** Default business-impact tier when this check FAILs. Defaults to P2 if omitted. */
  tier?: Tier;
  viewport_agnostic?: boolean;
  requires?: Array<"auth" | "network" | "console" | "lighthouse">;
  run(ctx: CheckContext, manifest: Manifest, route: string, viewport: Viewport): Promise<CheckResult>;
}

export function emptyResult(id: string, status: CheckStatus, issues: Issue[], durationMs: number): CheckResult {
  return { id, status, issues, evidence: {}, duration_ms: durationMs };
}

export function matchSuppression(
  manifest: Manifest,
  checkId: string,
  route: string,
  viewport: Viewport | undefined,
  message: string,
): { matched: true; reason: string } | { matched: false } {
  const list = manifest.suppressions ?? [];
  const activeEnv = (manifest as Manifest & { _active_env?: string })._active_env;
  for (const s of list) {
    if (s.check_id !== checkId) continue;
    if (s.env !== undefined && s.env !== activeEnv) continue;
    if (s.route !== undefined && s.route !== route) continue;
    if (s.viewport !== undefined && s.viewport !== viewport) continue;
    if (s.expires !== undefined && new Date(s.expires + "T00:00:00Z").getTime() < Date.now()) continue;
    if (matchPattern(s.pattern, message)) return { matched: true, reason: s.reason };
  }
  return { matched: false };
}

function matchPattern(pattern: string, haystack: string): boolean {
  if (pattern.startsWith("/") && pattern.endsWith("/") && pattern.length > 2) {
    try {
      return new RegExp(pattern.slice(1, -1)).test(haystack);
    } catch {
      return false;
    }
  }
  return haystack.includes(pattern);
}
