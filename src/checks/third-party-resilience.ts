import type { Browser, BrowserContext, ConsoleMessage, Page } from "playwright";

import type { Issue, Manifest, Viewport } from "../schemas.js";
import { isBeaconHost } from "../util/beacons.js";
import { isCrossOrigin } from "../util/origin.js";
import type { Check, NetworkEvent } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * Resilience to third-party-script failure.
 *
 * For each cross-origin script the site loads (excluding analytics beacons),
 * open a fresh BrowserContext, block JUST that URL via page.route(), navigate
 * to the same route, and observe whether `critical_selector` still renders
 * and whether new uncaught JS errors appeared.
 *
 * Decision matrix:
 *   baseline_renders=T, blocked_renders=T → PASS for this script (resilient)
 *   baseline_renders=T, blocked_renders=F → FAIL (hard runtime dependency)
 *   baseline_errors=0, blocked_errors>0   → WARN (soft degradation)
 *   baseline_renders=F                    → SKIP entire check (the site has
 *                                           a problem unrelated to 3p scripts)
 *
 * **OPT-IN.** Default `enabled: false` — doubles per-route page-load count.
 * First check in the codebase to open a new BrowserContext mid-run; the
 * pattern is documented in docs/SYSTEM_ARCHITECTURE.md.
 *
 * Tier P2 — most consumers can degrade gracefully; consumers with critical
 * 3p deps (Stripe.js, embedded checkout) should override to P1 via
 * tier_overrides.
 */

const DEFAULT_CRITICAL_SELECTOR = "h1";
const DEFAULT_MAX_SCRIPTS = 5;
const DEFAULT_TIMEOUT_MS = 60_000;

interface ScriptTestResult {
  url: string;
  baseline_renders: boolean;
  blocked_renders: boolean;
  baseline_errors: number;
  blocked_errors: number;
  blocked_first_error: string | null;
  verdict: "PASS" | "FAIL" | "WARN";
}

export const thirdPartyResilience: Check = {
  id: "third-party-resilience",
  tier: "P2",
  viewport_agnostic: true,
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.expectations?.third_party_resilience ?? {};

    if (cfg.enabled !== true) {
      return emptyResult(thirdPartyResilience.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const criticalSelector = cfg.critical_selector ?? DEFAULT_CRITICAL_SELECTOR;
    const maxScripts = cfg.max_scripts_to_test ?? DEFAULT_MAX_SCRIPTS;
    const timeoutMs = cfg.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    const additionalBeacons = (cfg.additional_beacon_hosts ?? [])
      .map((p) => safeRegex(p))
      .filter((r): r is RegExp => r !== null);

    let pageBase: URL;
    try {
      pageBase = new URL(ctx.page.url());
    } catch {
      return emptyResult(thirdPartyResilience.id, "SKIP", [], Math.round(performance.now() - start));
    }

    // Capture baseline state from the already-navigated page
    const baselineRenders = await selectorPresent(ctx.page, criticalSelector);
    const baselineErrors = countErrors(ctx.consoleMessages);

    if (!baselineRenders) {
      return emptyResult(
        thirdPartyResilience.id,
        "SKIP",
        [
          {
            route,
            viewport,
            message: `third-party-resilience: critical_selector '${criticalSelector}' did not render in baseline page — fix that before running resilience tests`,
            severity: "warning",
          },
        ],
        Math.round(performance.now() - start),
      );
    }

    const candidateScripts = identifyCrossOriginScripts(ctx.networkEvents, pageBase, additionalBeacons).slice(
      0,
      maxScripts,
    );

    if (candidateScripts.length === 0) {
      const result = emptyResult(thirdPartyResilience.id, "PASS", [], Math.round(performance.now() - start));
      result.details = {
        scripts_total: 0,
        scripts_tested: 0,
        critical_selector: criticalSelector,
      };
      return result;
    }

    const browser = ctx.page.context().browser();
    if (browser === null) {
      return emptyResult(
        thirdPartyResilience.id,
        "ERROR",
        [
          {
            route,
            viewport,
            message:
              "third-party-resilience: BrowserContext has no parent Browser — cannot open isolated test contexts",
            severity: "error",
          },
        ],
        Math.round(performance.now() - start),
      );
    }

    const fullRouteUrl = ctx.page.url();
    const issues: Issue[] = [];
    let suppressed = 0;
    const tested: ScriptTestResult[] = [];
    const deadline = start + timeoutMs;

    for (const scriptUrl of candidateScripts) {
      if (performance.now() >= deadline) break;
      const result = await testScript({
        scriptUrl,
        fullRouteUrl,
        browser,
        criticalSelector,
        baselineErrors,
        timeoutBudgetMs: deadline - performance.now(),
      });
      tested.push(result);

      if (result.verdict === "FAIL") {
        const msg = `third-party-resilience: blocking '${scriptUrl}' caused '${criticalSelector}' to disappear — site has a hard runtime dependency on this third-party script`;
        pushIssue(issues, manifest, route, viewport, msg, "error", scriptUrl, (n) => (suppressed += n));
      } else if (result.verdict === "WARN") {
        const errSnippet = result.blocked_first_error ?? "(unknown)";
        const msg = `third-party-resilience: blocking '${scriptUrl}' produced JS errors: '${errSnippet.slice(0, 120)}' — site degrades when this script fails`;
        pushIssue(issues, manifest, route, viewport, msg, "warning", scriptUrl, (n) => (suppressed += n));
      }
    }

    const duration = Math.round(performance.now() - start);
    const failed = issues.some((i) => i.severity === "error");
    const status = failed ? "FAIL" : "PASS";
    const result = emptyResult(thirdPartyResilience.id, status, issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    result.details = {
      scripts_total: candidateScripts.length,
      scripts_tested: tested.length,
      critical_selector: criticalSelector,
      timeout_ms: timeoutMs,
      tested_scripts_table: tested,
    };
    return result;
  },
};

export function identifyCrossOriginScripts(
  events: NetworkEvent[],
  pageBase: URL,
  additionalBeacons: RegExp[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ev of events) {
    if (ev.failed) continue;
    if (ev.response === null) continue;
    if (ev.request.resourceType() !== "script") continue;
    const url = ev.request.url();
    if (!isCrossOrigin(url, pageBase)) continue;
    if (isBeaconHost(url)) continue;
    if (additionalBeacons.length > 0 && matchesAny(url, additionalBeacons)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

interface TestScriptArgs {
  scriptUrl: string;
  fullRouteUrl: string;
  browser: Browser;
  criticalSelector: string;
  baselineErrors: number;
  timeoutBudgetMs: number;
}

async function testScript(args: TestScriptArgs): Promise<ScriptTestResult> {
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  const errors: string[] = [];

  try {
    context = await args.browser.newContext();
    page = await context.newPage();
    await page.route(args.scriptUrl, (route) => {
      route.abort("blockedbyclient").catch(() => {});
    });
    page.on("console", (msg: ConsoleMessage) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      errors.push(`pageerror: ${err.message}`);
    });

    const navTimeout = Math.max(5000, Math.min(args.timeoutBudgetMs, 15_000));
    try {
      await page.goto(args.fullRouteUrl, { timeout: navTimeout, waitUntil: "networkidle" });
    } catch {
      // Navigation timeout is itself a signal — proceed and check selector presence.
    }

    const renders = await selectorPresent(page, args.criticalSelector);
    const errorCount = errors.length;
    const baselineRenders = true; // we only get here when baseline rendered (caller's invariant)
    const verdict: ScriptTestResult["verdict"] = !renders ? "FAIL" : errorCount > args.baselineErrors ? "WARN" : "PASS";

    return {
      url: args.scriptUrl,
      baseline_renders: baselineRenders,
      blocked_renders: renders,
      baseline_errors: args.baselineErrors,
      blocked_errors: errorCount,
      blocked_first_error: errors[0] ?? null,
      verdict,
    };
  } finally {
    if (page !== null) await page.close().catch(() => {});
    if (context !== null) await context.close().catch(() => {});
  }
}

async function selectorPresent(page: Page, selector: string): Promise<boolean> {
  try {
    const handle = await page.$(selector);
    return handle !== null;
  } catch {
    return false;
  }
}

function countErrors(messages: ConsoleMessage[]): number {
  let n = 0;
  for (const m of messages) {
    try {
      if (m.type() === "error") n += 1;
    } catch {
      // ignore
    }
  }
  return n;
}

function safeRegex(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

function matchesAny(url: string, patterns: RegExp[]): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return patterns.some((re) => re.test(host) || re.test(url));
}

function pushIssue(
  issues: Issue[],
  manifest: Manifest,
  route: string,
  viewport: Viewport,
  message: string,
  severity: "error" | "warning",
  location: string,
  onSuppressed: (n: number) => void,
): void {
  const sup = matchSuppression(manifest, thirdPartyResilience.id, route, viewport, message);
  if (sup.matched) {
    onSuppressed(1);
    return;
  }
  issues.push({ route, viewport, message, location, severity });
}
