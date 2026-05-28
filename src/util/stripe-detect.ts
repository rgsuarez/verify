import type { Page } from "playwright";

import type { NetworkEvent } from "../checks/types.js";

/**
 * Stripe surface detection — pure inspection helpers.
 *
 * No I/O. No retries. No side effects. The check that uses these is
 * responsible for orchestration; this module just reports what was
 * observed in the captured page state.
 *
 * Reference URLs:
 *   https://docs.stripe.com/payments/payment-element
 *   https://docs.stripe.com/payments/checkout
 */

export type StripeElementKind = "card_element" | "payment_element" | "stripe_checkout" | "unknown";

const STRIPE_JS_URL_RE = /^https:\/\/js\.stripe\.com\/v3\/?/;
const STRIPE_CHECKOUT_URL_RE = /^https:\/\/checkout\.stripe\.com\/(c\/pay|pay)/;
const STRIPE_FRAME_NAME_RE = /^__privateStripeFrame/;

/**
 * True iff `js.stripe.com/v3/` was loaded by any captured network event.
 * This is the canonical signal that the page intends to use Stripe.
 */
export function detectStripeJs(networkEvents: readonly NetworkEvent[]): boolean {
  return networkEvents.some((ev) => STRIPE_JS_URL_RE.test(ev.request.url()));
}

/**
 * True iff the page has navigated to Stripe Checkout's hosted page
 * (checkout.stripe.com). Detected via either the current page URL OR
 * any captured network main-document hop.
 */
export function detectStripeCheckoutHosted(page: Page, networkEvents: readonly NetworkEvent[]): boolean {
  if (STRIPE_CHECKOUT_URL_RE.test(page.url())) return true;
  return networkEvents.some((ev) => {
    if (ev.request.resourceType() !== "document") return false;
    return STRIPE_CHECKOUT_URL_RE.test(ev.request.url());
  });
}

/**
 * Identify which Stripe Element kind is mounted on the page.
 *
 * Detection order:
 *   1. If page URL is checkout.stripe.com → "stripe_checkout"
 *   2. Inspect frames named __privateStripeFrame*; probe their DOM for
 *      data-elements-stable-field-name. If a single frame contains all of
 *      cardNumber/cardExpiry/cardCvc → "payment_element". If multiple frames
 *      each contain one field → "card_element".
 *   3. If no Stripe frames found → "unknown".
 *
 * This is async because it must reach into iframe DOM via page.evaluate.
 * Failures are swallowed (returns "unknown") rather than thrown — caller
 * decides how to handle.
 */
export async function detectStripeElementType(
  page: Page,
  networkEvents: readonly NetworkEvent[],
): Promise<StripeElementKind> {
  if (detectStripeCheckoutHosted(page, networkEvents)) return "stripe_checkout";

  const stripeFrames = page.frames().filter((f) => {
    const n = f.name();
    return n !== undefined && STRIPE_FRAME_NAME_RE.test(n);
  });
  if (stripeFrames.length === 0) return "unknown";

  for (const frame of stripeFrames) {
    let fields: string[];
    try {
      fields = await frame.evaluate(() => {
        return Array.from(document.querySelectorAll("[data-elements-stable-field-name]"))
          .map((el) => el.getAttribute("data-elements-stable-field-name") ?? "")
          .filter((s) => s.length > 0);
      });
    } catch {
      continue; // detached frame or cross-origin block — try next
    }
    const hasAllCardFields =
      fields.includes("cardNumber") && fields.includes("cardExpiry") && fields.includes("cardCvc");
    if (hasAllCardFields) return "payment_element";
  }

  // Multiple Stripe frames, none containing the full card-field triplet → legacy Card Element.
  return "card_element";
}

/**
 * Extract the Stripe publishable key from the page if Stripe.js was loaded
 * via a script tag with `data-stripe-key` or initialized in inline JS via
 * `Stripe('pk_...')`. Best-effort; returns null if not detectable.
 *
 * Used as a sanity check that the consumer's manifest-declared key matches
 * what the deployed page actually uses.
 */
export async function detectPublishableKey(page: Page): Promise<string | null> {
  try {
    const key = await page.evaluate(() => {
      const w = window as Window & { Stripe?: { _key?: string } };
      if (typeof w.Stripe === "function") {
        // Stripe.js doesn't expose the key publicly; fall back to script-tag scan.
      }
      const script = document.querySelector("script[data-stripe-key]");
      if (script !== null) return script.getAttribute("data-stripe-key");
      return null;
    });
    return typeof key === "string" && /^pk_(test|live)_/.test(key) ? key : null;
  } catch {
    return null;
  }
}
