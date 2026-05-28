import type { Page } from "playwright";

import type { StripePaymentIntent } from "./stripe-client.js";

/**
 * 3D Secure handling — split into test-mode automation (works) and
 * live-mode detection (graceful fail; live 3DS is not bypassable).
 *
 * Test-mode 3DS modal is a 3-deep iframe stack:
 *   body > div > iframe (outer modal)
 *     #challengeFrame
 *       iframe[name="acsFrame"]
 *         button "Complete authentication" / "Fail authentication"
 *
 * Live-mode 3DS challenges require real customer interaction (SMS push,
 * banking-app approval, etc.) and CANNOT be automated. The right design
 * is to detect them and fail clearly with operator remediation
 * instructions (Stripe Radar whitelist).
 *
 * Reference URLs:
 *   https://docs.stripe.com/payments/3d-secure/authentication-flow
 *   https://docs.stripe.com/testing#regulatory-cards
 */

export type ThreeDsTestOutcome = "complete" | "fail";

export type ThreeDsTestResult =
  | { status: "completed" }
  | { status: "failed_by_request" }
  | { status: "no_challenge_appeared" }
  | { status: "selector_not_found"; reason: string };

/**
 * Drive the test-mode 3DS modal to completion (or deliberate failure).
 * Returns "no_challenge_appeared" if no 3DS modal materializes within
 * the timeout — that's not an error; not all test cards trigger 3DS.
 */
export async function completeTestMode3DSChallenge(
  page: Page,
  opts: { outcome?: ThreeDsTestOutcome; timeoutMs?: number } = {},
): Promise<ThreeDsTestResult> {
  const outcome = opts.outcome ?? "complete";
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const buttonText = outcome === "complete" ? "Complete authentication" : "Fail authentication";

  try {
    // Stripe documentation pins this 3-iframe-deep selector chain.
    // The outer iframe is the LAST iframe on body > div in test mode.
    const outer = page.frameLocator("body > div > iframe").last();
    const challenge = outer.frameLocator("#challengeFrame");
    const acs = challenge.frameLocator('iframe[name="acsFrame"]');
    const button = acs.getByRole("button", { name: buttonText });

    await button.waitFor({ state: "visible", timeout: timeoutMs });
    await button.click();

    return outcome === "fail" ? { status: "failed_by_request" } : { status: "completed" };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    // Distinguish "no challenge appeared" (timeout finding the iframe) from
    // "selector chain broken" (frame found, button missing → real bug).
    if (/Timeout.*waiting for/i.test(msg) || /waiting for locator/i.test(msg)) {
      return { status: "no_challenge_appeared" };
    }
    return { status: "selector_not_found", reason: msg.slice(0, 200) };
  }
}

/**
 * Detect whether a PaymentIntent currently requires 3DS interactive
 * customer action. Pure check on the PI shape — no I/O.
 *
 * Live 3DS surfaces as `next_action.type === "use_stripe_sdk"` (modern
 * Stripe.js handles it client-side) or `redirect_to_url` (older
 * browser-redirect flow). Both are operator-action-required in live mode.
 */
export function isLive3DSChallenge(pi: StripePaymentIntent): boolean {
  if (pi.status !== "requires_action") return false;
  const type = pi.next_action?.type;
  return type === "use_stripe_sdk" || type === "redirect_to_url";
}

/**
 * Check whether a 3DS modal is currently visible on the page (without
 * trying to interact with it). Useful for distinguishing "challenge
 * appeared" from "submission silently failed."
 */
export async function isTestMode3DSModalVisible(page: Page): Promise<boolean> {
  try {
    const outerFrames = page.frames().filter((f) => /stripe\.com.*\/v3\/three-ds-2-challenge/.test(f.url()));
    return outerFrames.length > 0;
  } catch {
    return false;
  }
}

/**
 * Build the operator-facing remediation message for a live 3DS challenge.
 * Includes the dashboard URL + the suggested Radar rule.
 */
export function buildLive3DSRemediationMessage(args: {
  payment_intent_id: string;
  amount_cents: number;
  card_fingerprint?: string | null;
}): string {
  const amount = (args.amount_cents / 100).toFixed(2);
  const fpClause =
    args.card_fingerprint !== null && args.card_fingerprint !== undefined
      ? `card_fingerprint = '${args.card_fingerprint}'`
      : `card_fingerprint = '<your-automation-card-fp>'`;
  const amountCeil = Math.max(args.amount_cents + 100, 1000); // give some headroom
  return `Live 3DS challenge presented for ${args.payment_intent_id} (amount $${amount}). Cannot complete automation. Whitelist this card in Stripe Radar (https://dashboard.stripe.com/radar/rules) with rule: \`${fpClause} AND :amount_in_usd: < ${amountCeil / 100} → allow\`. Charge will be auto-refunded by next live run.`;
}
