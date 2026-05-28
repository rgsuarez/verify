import type { Frame, Page, Request, Response } from "playwright";
import { describe, expect, it } from "vitest";

import type { NetworkEvent } from "../../src/checks/types.js";
import {
  detectStripeCheckoutHosted,
  detectStripeElementType,
  detectStripeJs,
} from "../../src/util/stripe-detect.js";

function mkEvent(url: string, resourceType = "script"): NetworkEvent {
  return {
    request: { url: () => url, resourceType: () => resourceType } as unknown as Request,
    response: { status: () => 200 } as unknown as Response,
    failed: false,
  };
}

function mkPage(url: string, frames: Array<{ name: string; fields?: string[] }> = []): Page {
  return {
    url: () => url,
    frames: () =>
      frames.map(
        (f) =>
          ({
            name: () => f.name,
            evaluate: async () => f.fields ?? [],
          }) as unknown as Frame,
      ),
  } as unknown as Page;
}

describe("util/stripe-detect", () => {
  describe("detectStripeJs", () => {
    it("true when js.stripe.com/v3 was loaded", () => {
      const events = [mkEvent("https://js.stripe.com/v3/")];
      expect(detectStripeJs(events)).toBe(true);
    });

    it("true when js.stripe.com/v3/something.js was loaded", () => {
      const events = [mkEvent("https://js.stripe.com/v3/elements.js")];
      expect(detectStripeJs(events)).toBe(true);
    });

    it("false when no Stripe.js loaded", () => {
      const events = [mkEvent("https://example.com/app.js")];
      expect(detectStripeJs(events)).toBe(false);
    });

    it("false on an empty event list", () => {
      expect(detectStripeJs([])).toBe(false);
    });

    it("ignores stripe.com URLs that are NOT js.stripe.com/v3", () => {
      const events = [mkEvent("https://api.stripe.com/v1/payment_intents")];
      expect(detectStripeJs(events)).toBe(false);
    });
  });

  describe("detectStripeCheckoutHosted", () => {
    it("true when current page URL is checkout.stripe.com/c/pay/...", () => {
      const page = mkPage("https://checkout.stripe.com/c/pay/cs_test_xyz");
      expect(detectStripeCheckoutHosted(page, [])).toBe(true);
    });

    it("true when a document navigation was made to checkout.stripe.com", () => {
      const page = mkPage("https://example.com/");
      const events = [mkEvent("https://checkout.stripe.com/c/pay/cs_test_xyz", "document")];
      expect(detectStripeCheckoutHosted(page, events)).toBe(true);
    });

    it("false when neither", () => {
      const page = mkPage("https://example.com/");
      expect(detectStripeCheckoutHosted(page, [])).toBe(false);
    });
  });

  describe("detectStripeElementType", () => {
    it("returns 'stripe_checkout' when URL is hosted Checkout", async () => {
      const page = mkPage("https://checkout.stripe.com/c/pay/cs_test_xyz");
      expect(await detectStripeElementType(page, [])).toBe("stripe_checkout");
    });

    it("returns 'unknown' when no Stripe frames present", async () => {
      const page = mkPage("https://example.com/", []);
      expect(await detectStripeElementType(page, [])).toBe("unknown");
    });

    it("returns 'payment_element' when one frame has all 3 card fields", async () => {
      const page = mkPage("https://example.com/", [
        { name: "__privateStripeFrame123", fields: ["cardNumber", "cardExpiry", "cardCvc"] },
      ]);
      expect(await detectStripeElementType(page, [])).toBe("payment_element");
    });

    it("returns 'card_element' when multiple frames each have one field", async () => {
      const page = mkPage("https://example.com/", [
        { name: "__privateStripeFrame111", fields: ["cardNumber"] },
        { name: "__privateStripeFrame222", fields: ["cardExpiry"] },
        { name: "__privateStripeFrame333", fields: ["cardCvc"] },
      ]);
      expect(await detectStripeElementType(page, [])).toBe("card_element");
    });

    it("ignores frames not named __privateStripeFrame*", async () => {
      const page = mkPage("https://example.com/", [
        { name: "google-ad", fields: ["cardNumber", "cardExpiry", "cardCvc"] },
      ]);
      expect(await detectStripeElementType(page, [])).toBe("unknown");
    });

    it("survives an iframe whose evaluate throws (detached / cross-origin)", async () => {
      const page = {
        url: () => "https://example.com/",
        frames: () => [
          { name: () => "__privateStripeFrame1", evaluate: async () => { throw new Error("detached"); } },
          { name: () => "__privateStripeFrame2", evaluate: async () => ["cardNumber", "cardExpiry", "cardCvc"] },
        ],
      } as unknown as Page;
      expect(await detectStripeElementType(page, [])).toBe("payment_element");
    });
  });
});
