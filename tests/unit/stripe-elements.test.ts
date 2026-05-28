import type { Locator, Page } from "playwright";
import { describe, expect, it } from "vitest";

import { submitButtonLocator } from "../../src/util/stripe-elements.js";

describe("util/stripe-elements — pure helpers", () => {
  describe("submitButtonLocator", () => {
    it("uses override selector when provided", () => {
      const calls: string[] = [];
      const fakePage = {
        locator: (sel: string): Locator => {
          calls.push(sel);
          return { first: () => ({} as Locator) } as unknown as Locator;
        },
      } as unknown as Page;
      submitButtonLocator(fakePage, "#my-custom-submit");
      expect(calls[0]).toBe("#my-custom-submit");
    });

    it("uses a sensible default selector stack when no override", () => {
      const calls: string[] = [];
      const fakePage = {
        locator: (sel: string): Locator => {
          calls.push(sel);
          return { first: () => ({} as Locator) } as unknown as Locator;
        },
      } as unknown as Page;
      submitButtonLocator(fakePage);
      expect(calls[0]).toContain('button[type="submit"]');
      expect(calls[0]).toContain('Pay');
      expect(calls[0]).toContain('Place order');
    });
  });
});

// fillCardElement, fillPaymentElement, maybeStripeFrameLocator exercise real
// Playwright Frame/FrameLocator protocols that aren't reasonably mockable
// without spinning up a full Playwright page. Those paths are covered by
// the integration tests (tests/integration/stripe-checkout-test-real-server.test.ts)
// where a real Chromium navigates a fake Stripe Element page.
