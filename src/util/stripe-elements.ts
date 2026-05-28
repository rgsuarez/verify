import type { Frame, FrameLocator, Locator, Page } from "playwright";

import type { StripeElementKind } from "./stripe-detect.js";

/**
 * Playwright helpers for filling Stripe Element iframes.
 *
 * Selectors used here are Stripe's documented STABLE selectors:
 *   data-elements-stable-field-name="cardNumber|cardExpiry|cardCvc|postalCode"
 * Source: https://docs.stripe.com/payments/payment-element/best-practices
 *
 * The iframe-name pattern `__privateStripeFrame*` has been stable since
 * Stripe.js v3 launched in 2017.
 */

const STRIPE_FRAME_NAME = 'iframe[name^="__privateStripeFrame"]';

export interface CardData {
  number: string; // "4242424242424242" — no spaces
  exp: string; // "MM/YY" e.g. "12/34"
  cvc: string; // "123" or "1234" for Amex
  postal?: string; // "12345" — only when the field is present
}

export interface FillResult {
  filled: Array<"number" | "exp" | "cvc" | "postal">;
  skipped: Array<"number" | "exp" | "cvc" | "postal">;
  duration_ms: number;
}

/**
 * Fill a Stripe Card Element (legacy multi-iframe). Each field lives in its
 * own iframe. Iterates page.frames() looking for the iframe containing each
 * stable-field-name attribute.
 */
export async function fillCardElement(
  page: Page,
  card: CardData,
  opts: { timeoutMs?: number } = {},
): Promise<FillResult> {
  const start = performance.now();
  const timeout = opts.timeoutMs ?? 15_000;
  const filled: FillResult["filled"] = [];
  const skipped: FillResult["skipped"] = [];

  const fillOne = async (name: "cardNumber" | "cardExpiry" | "cardCvc" | "postalCode", value: string) => {
    const frame = await findFrameWithField(page, name, timeout);
    if (frame === null) {
      skipped.push(fieldKeyOf(name));
      return;
    }
    const input = frame.locator(`[data-elements-stable-field-name="${name}"]`).first();
    await input.waitFor({ state: "visible", timeout });
    await input.fill(value);
    filled.push(fieldKeyOf(name));
  };

  await fillOne("cardNumber", card.number);
  await fillOne("cardExpiry", card.exp);
  await fillOne("cardCvc", card.cvc);
  if (card.postal !== undefined) {
    await fillOne("postalCode", card.postal);
  }

  return { filled, skipped, duration_ms: Math.round(performance.now() - start) };
}

/**
 * Fill a Payment Element (modern unified iframe). All card fields share
 * one __privateStripeFrame*; we locate the frame once and fill within it.
 */
export async function fillPaymentElement(
  page: Page,
  card: CardData,
  opts: { timeoutMs?: number } = {},
): Promise<FillResult> {
  const start = performance.now();
  const timeout = opts.timeoutMs ?? 15_000;
  const frameLocator = page.frameLocator(STRIPE_FRAME_NAME);

  // Wait for the canonical card-number field to be visible — that's the
  // signal the Element has finished mounting.
  await frameLocator
    .locator('[data-elements-stable-field-name="cardNumber"]')
    .first()
    .waitFor({ state: "visible", timeout });

  const filled: FillResult["filled"] = [];
  const skipped: FillResult["skipped"] = [];

  const tryFill = async (name: "cardNumber" | "cardExpiry" | "cardCvc" | "postalCode", value: string) => {
    const loc = frameLocator.locator(`[data-elements-stable-field-name="${name}"]`).first();
    try {
      await loc.waitFor({ state: "visible", timeout: 2000 });
      await loc.fill(value);
      filled.push(fieldKeyOf(name));
    } catch {
      skipped.push(fieldKeyOf(name));
    }
  };

  await tryFill("cardNumber", card.number);
  await tryFill("cardExpiry", card.exp);
  await tryFill("cardCvc", card.cvc);
  if (card.postal !== undefined) {
    await tryFill("postalCode", card.postal);
  }

  return { filled, skipped, duration_ms: Math.round(performance.now() - start) };
}

/**
 * Dispatch to the right filler based on detected kind.
 */
export async function fillStripeElement(
  page: Page,
  kind: StripeElementKind,
  card: CardData,
  opts: { timeoutMs?: number } = {},
): Promise<FillResult> {
  if (kind === "payment_element") return fillPaymentElement(page, card, opts);
  if (kind === "card_element") return fillCardElement(page, card, opts);
  // For "stripe_checkout" the consumer's manifest typically declares Stripe-Checkout-specific
  // selectors directly; fillStripeElement should not be called in that case. Fall through to
  // CardElement filler as a safe default.
  if (kind === "stripe_checkout") return fillCardElement(page, card, opts);
  // "unknown" — last-ditch attempt with the Payment Element pattern.
  return fillPaymentElement(page, card, opts);
}

/**
 * Locate the iframe that contains a specific stable-field-name attribute.
 * Returns null after `timeoutMs` if not found. Polls every 200ms.
 */
async function findFrameWithField(page: Page, name: string, timeoutMs: number): Promise<Frame | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const fname = frame.name();
      if (fname === undefined || !fname.startsWith("__privateStripeFrame")) continue;
      try {
        const found = await frame.evaluate(
          (n) => document.querySelector(`[data-elements-stable-field-name="${n}"]`) !== null,
          name,
        );
        if (found) return frame;
      } catch {
        // Detached / cross-origin — keep scanning.
      }
    }
    await new Promise<void>((r) => setTimeout(r, 200));
  }
  return null;
}

function fieldKeyOf(name: "cardNumber" | "cardExpiry" | "cardCvc" | "postalCode"): "number" | "exp" | "cvc" | "postal" {
  switch (name) {
    case "cardNumber":
      return "number";
    case "cardExpiry":
      return "exp";
    case "cardCvc":
      return "cvc";
    case "postalCode":
      return "postal";
  }
}

/**
 * Locate the submit button on the checkout page. Default selectors plus
 * a manifest-declared override.
 */
export function submitButtonLocator(page: Page, override?: string): Locator {
  if (override !== undefined) return page.locator(override).first();
  return page
    .locator(
      'button[type="submit"], button:has-text("Pay"), button:has-text("Submit"), button:has-text("Place order"), button:has-text("Complete purchase")',
    )
    .first();
}

/**
 * Re-export a frameLocator-shaped utility for tests that want to assert
 * Element presence without filling. Returns null when no Stripe frame is
 * found within the page (avoids the Playwright FrameLocator-with-no-match
 * footgun where waiting times out instead of resolving to null).
 */
export function maybeStripeFrameLocator(page: Page): FrameLocator | null {
  const stripeFrames = page.frames().filter((f) => {
    const n = f.name();
    return n !== undefined && n.startsWith("__privateStripeFrame");
  });
  if (stripeFrames.length === 0) return null;
  return page.frameLocator(STRIPE_FRAME_NAME);
}
