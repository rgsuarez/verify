import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { Browser, Page } from "playwright";

import type { Issue, Manifest, StripeTestCheckoutExpectation, Viewport } from "../schemas.js";
import { detectStripeElementType, detectStripeJs, type StripeElementKind } from "../util/stripe-detect.js";
import { fillStripeElement, submitButtonLocator, type CardData } from "../util/stripe-elements.js";
import { completeTestMode3DSChallenge } from "../util/stripe-3ds.js";
import type { Check, CheckContext } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * stripe-checkout-test — E2E test-mode validation of Stripe checkout
 * flows. Auto-engages when Stripe.js is loaded by the route.
 *
 * Behaviors:
 *   - Stripe.js NOT detected on this route             → SKIP silently
 *   - Stripe.js detected, no manifest config           → SKIP with WARNING
 *     (operator told what to declare)
 *   - manifest.expectations.stripe.test_checkout.enabled === false  → SKIP
 *   - Otherwise → drive the full flow with a test card
 *
 * Tier P0 — broken checkout is the canonical revenue-blocker.
 *
 * Test cards (Stripe documented, 2026):
 *   "success"             → 4242 4242 4242 4242
 *   "insufficient_funds"  → 4000 0000 0000 9995  (expected to FAIL)
 *   "generic_decline"     → 4000 0000 0000 0002  (expected to FAIL)
 *   "always_3ds"          → 4000 0027 6000 3184  (test-mode 3DS auto-completed)
 */

const TEST_CARDS: Record<NonNullable<StripeTestCheckoutExpectation["test_card"]>, CardData> = {
  success: { number: "4242424242424242", exp: "12/34", cvc: "123", postal: "12345" },
  insufficient_funds: { number: "4000000000009995", exp: "12/34", cvc: "123", postal: "12345" },
  generic_decline: { number: "4000000000000002", exp: "12/34", cvc: "123", postal: "12345" },
  always_3ds: { number: "4000002760003184", exp: "12/34", cvc: "123", postal: "12345" },
};

export const stripeCheckoutTest: Check = {
  id: "stripe-checkout-test",
  tier: "P0",
  viewport_agnostic: true,
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.expectations?.stripe?.test_checkout;

    // Explicit opt-out
    if (cfg?.enabled === false) {
      return emptyResult(stripeCheckoutTest.id, "SKIP", [], Math.round(performance.now() - start));
    }

    // Detect Stripe.js on the captured route
    const stripeDetected = detectStripeJs(ctx.networkEvents);
    if (!stripeDetected) {
      return emptyResult(stripeCheckoutTest.id, "SKIP", [], Math.round(performance.now() - start));
    }

    // Stripe detected but no manifest config → emit WARNING and SKIP
    if (cfg === undefined) {
      const msg = `stripe-checkout-test: Stripe.js detected on route '${route}' but no manifest config; declare 'expectations.stripe.test_checkout.{route, success_criterion}' for full E2E coverage`;
      const sup = matchSuppression(manifest, stripeCheckoutTest.id, route, viewport, msg);
      const issues: Issue[] = sup.matched ? [] : [{ route, viewport, message: msg, severity: "warning" }];
      const result = emptyResult(stripeCheckoutTest.id, "SKIP", issues, Math.round(performance.now() - start));
      if (sup.matched) result.suppressed_issue_count = 1;
      result.details = { stripe_detected: true, manifest_config: false };
      return result;
    }

    // Validate route alignment
    if (cfg.route !== route) {
      // We were invoked on a route this check isn't configured for; skip silently
      // (this can happen because viewport_agnostic checks run on every route).
      return emptyResult(stripeCheckoutTest.id, "SKIP", [], Math.round(performance.now() - start));
    }

    // Run the actual flow
    const issues: Issue[] = [];
    const evidence: Record<string, string> = {};
    let suppressed = 0;
    const details: Record<string, unknown> = { stripe_detected: true };

    const browser = ctx.page.context().browser();
    if (browser === null) {
      return emptyResult(
        stripeCheckoutTest.id,
        "ERROR",
        [
          {
            route,
            viewport,
            message: "stripe-checkout-test: BrowserContext has no parent Browser — cannot open isolated test context",
            severity: "error",
          },
        ],
        Math.round(performance.now() - start),
      );
    }

    const flowResult = await runCheckoutFlow({
      browser,
      manifest,
      cfg,
      route,
      viewport,
      evidenceDir: ctx.evidenceDir,
      // re-use the existing page's URL to derive the absolute route URL
      baseUrl: deriveBaseUrl(manifest, ctx),
    });

    Object.assign(evidence, flowResult.evidence);
    Object.assign(details, flowResult.details);

    for (const issueMessage of flowResult.errorMessages) {
      const sup = matchSuppression(manifest, stripeCheckoutTest.id, route, viewport, issueMessage);
      if (sup.matched) {
        suppressed += 1;
        continue;
      }
      issues.push({ route, viewport, message: issueMessage, severity: "error" });
    }

    const duration = Math.round(performance.now() - start);
    const failed = issues.length > 0 || flowResult.status === "fail";
    const result = emptyResult(
      stripeCheckoutTest.id,
      flowResult.status === "skipped" ? "SKIP" : failed ? "FAIL" : "PASS",
      issues,
      duration,
    );
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    result.evidence = evidence;
    result.details = details;
    return result;
  },
};

interface FlowResult {
  status: "pass" | "fail" | "skipped";
  errorMessages: string[];
  evidence: Record<string, string>;
  details: Record<string, unknown>;
}

interface RunCheckoutArgs {
  browser: Browser;
  manifest: Manifest;
  cfg: StripeTestCheckoutExpectation;
  route: string;
  viewport: Viewport;
  evidenceDir: string;
  baseUrl: string;
}

async function runCheckoutFlow(args: RunCheckoutArgs): Promise<FlowResult> {
  const errors: string[] = [];
  const evidence: Record<string, string> = {};
  const details: Record<string, unknown> = {};
  const timeout = args.cfg.timeout_ms ?? 60_000;
  const testCardKind = args.cfg.test_card ?? "success";
  const card = TEST_CARDS[testCardKind];

  const context = await args.browser.newContext();
  const page = await context.newPage();

  try {
    // Optional: cart setup
    if (args.cfg.cart_setup_url !== undefined) {
      const setupUrl = makeAbsolute(args.baseUrl, args.cfg.cart_setup_url);
      try {
        await page.goto(setupUrl, { timeout: 15_000, waitUntil: "domcontentloaded" });
      } catch (e: unknown) {
        errors.push(`stripe-checkout-test: cart_setup_url '${setupUrl}' failed to load: ${errMsg(e)}`);
      }
    }

    // Navigate to the checkout route
    const checkoutUrl = makeAbsolute(args.baseUrl, args.cfg.route);
    try {
      await page.goto(checkoutUrl, { timeout: 30_000, waitUntil: "networkidle" });
    } catch (e: unknown) {
      errors.push(`stripe-checkout-test: failed to navigate to ${checkoutUrl}: ${errMsg(e)}`);
      return finalize("fail", errors, evidence, details);
    }

    // Pre-submit screenshot
    evidence.pre_submit_screenshot = await tryScreenshot(page, args.evidenceDir, args.route, "pre-submit");

    // Detect Element kind (or honor manifest override)
    let kind: StripeElementKind;
    if (args.cfg.payment_form_kind !== undefined && args.cfg.payment_form_kind !== "auto") {
      kind = args.cfg.payment_form_kind;
    } else {
      kind = await detectStripeElementType(page, []);
    }
    details.element_kind = kind;

    if (kind === "unknown") {
      errors.push(
        `stripe-checkout-test: no Stripe Element iframe detected on '${args.cfg.route}' after navigation; check that Stripe.js loads and mounts the Element on this page`,
      );
      return finalize("fail", errors, evidence, details);
    }

    // Fill the card form
    let fillResult;
    try {
      fillResult = await fillStripeElement(page, kind, card, { timeoutMs: 15_000 });
    } catch (e: unknown) {
      errors.push(`stripe-checkout-test: failed to fill Stripe Element: ${errMsg(e)}`);
      return finalize("fail", errors, evidence, details);
    }
    details.fill_result = fillResult;

    if (!fillResult.filled.includes("number")) {
      errors.push(
        "stripe-checkout-test: card number input never appeared (waited 15s after navigation); Stripe Element may have failed to mount",
      );
      return finalize("fail", errors, evidence, details);
    }

    // Submit
    try {
      const submit = submitButtonLocator(page, args.cfg.submit_selector);
      await submit.waitFor({ state: "visible", timeout: 5000 });
      await submit.click();
    } catch (e: unknown) {
      errors.push(`stripe-checkout-test: failed to click submit button: ${errMsg(e)}`);
      return finalize("fail", errors, evidence, details);
    }

    // 3DS handling (test mode)
    const tds = await completeTestMode3DSChallenge(page, { timeoutMs: 5000 });
    details.threeds_result = tds;
    if (testCardKind === "always_3ds" && tds.status === "no_challenge_appeared") {
      errors.push(
        "stripe-checkout-test: test_card=always_3ds but no 3DS challenge appeared; expected the test-mode modal to materialize",
      );
      return finalize("fail", errors, evidence, details);
    }
    if (tds.status === "selector_not_found") {
      errors.push(`stripe-checkout-test: 3DS modal appeared but selector chain broke: ${tds.reason}`);
      return finalize("fail", errors, evidence, details);
    }

    // Success criterion
    try {
      if (args.cfg.success_criterion.kind === "selector") {
        await page.locator(args.cfg.success_criterion.value).first().waitFor({ state: "visible", timeout });
      } else {
        const re = new RegExp(args.cfg.success_criterion.value);
        await page.waitForURL(re, { timeout });
      }
    } catch (e: unknown) {
      errors.push(
        `stripe-checkout-test: payment submitted but success criterion (${args.cfg.success_criterion.kind}: '${args.cfg.success_criterion.value}') not met within ${timeout}ms: ${errMsg(e)}`,
      );
      evidence.post_submit_screenshot = await tryScreenshot(page, args.evidenceDir, args.route, "post-submit-fail");
      return finalize("fail", errors, evidence, details);
    }

    // Decline cards SHOULD fail the flow (negative testing)
    if (testCardKind === "insufficient_funds" || testCardKind === "generic_decline") {
      errors.push(
        `stripe-checkout-test: test_card=${testCardKind} but checkout reached success state — expected the page to reject the payment`,
      );
      evidence.post_submit_screenshot = await tryScreenshot(page, args.evidenceDir, args.route, "post-submit");
      return finalize("fail", errors, evidence, details);
    }

    evidence.post_submit_screenshot = await tryScreenshot(page, args.evidenceDir, args.route, "post-submit");
    return finalize("pass", errors, evidence, details);
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

function finalize(
  status: "pass" | "fail" | "skipped",
  errors: string[],
  evidence: Record<string, string>,
  details: Record<string, unknown>,
): FlowResult {
  return { status, errorMessages: errors, evidence, details };
}

async function tryScreenshot(page: Page, evidenceDir: string, route: string, label: string): Promise<string> {
  const safeName = (s: string): string => s.replace(/[^a-z0-9-]+/gi, "_").replace(/^_+|_+$/g, "") || "root";
  const path = resolve(evidenceDir, "stripe-checkout", `${safeName(route)}-${label}.png`);
  try {
    await page.screenshot({ path, fullPage: false });
    return path;
  } catch {
    // Fall back to a placeholder file so the evidence map at least logs the attempt
    try {
      await writeFile(path, "screenshot capture failed", "utf8");
    } catch {
      /* ignore */
    }
    return path;
  }
}

function deriveBaseUrl(manifest: Manifest, ctx: CheckContext): string {
  try {
    return new URL(ctx.page.url()).origin;
  } catch {
    const envName = Object.keys(manifest.envs)[0]!;
    return manifest.envs[envName]?.base_url ?? "";
  }
}

function makeAbsolute(baseUrl: string, path: string): string {
  if (/^https?:\/\//.test(path)) return path;
  return baseUrl.replace(/\/$/, "") + (path.startsWith("/") ? path : "/" + path);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Re-export join for test ergonomics
void join;
