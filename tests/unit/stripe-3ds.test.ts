import type { FrameLocator, Locator, Page } from "playwright";
import { describe, expect, it } from "vitest";

import type { StripePaymentIntent } from "../../src/util/stripe-client.js";
import {
  buildLive3DSRemediationMessage,
  completeTestMode3DSChallenge,
  isLive3DSChallenge,
  isTestMode3DSModalVisible,
} from "../../src/util/stripe-3ds.js";

/**
 * Build a mock Page where the 3DS button chain resolves (or fails) per config.
 * The frameLocator chain is deep: page.frameLocator → frameLocator → frameLocator → getByRole.
 */
function mkMock3DSPage(config: {
  buttonReady: boolean;
  clickSucceeds?: boolean;
  waitError?: string;
  urls?: string[];
}): Page {
  const clickSucceeds = config.clickSucceeds ?? true;

  const button: Partial<Locator> = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    waitFor: (async (opts?: any): Promise<void> => {
      if (!config.buttonReady) {
        throw new Error(config.waitError ?? "Timeout waiting for locator");
      }
      void opts;
    }) as Locator["waitFor"],
    click: (async (): Promise<void> => {
      if (!clickSucceeds) throw new Error("click blocked");
    }) as Locator["click"],
  };

  const acs: Partial<FrameLocator> = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getByRole: ((_role: string, _opts?: any) => button as Locator) as FrameLocator["getByRole"],
  };
  const challenge: Partial<FrameLocator> = {
    frameLocator: (() => acs as FrameLocator) as FrameLocator["frameLocator"],
  };
  const outer: Partial<FrameLocator> = {
    frameLocator: (() => challenge as FrameLocator) as FrameLocator["frameLocator"],
  };
  const frameLocatorChain: Partial<FrameLocator> = {
    // `.last()` returns itself in this mock — simplest thing that works
    last: (() => outer as FrameLocator) as FrameLocator["last"],
    frameLocator: (() => challenge as FrameLocator) as FrameLocator["frameLocator"],
    getByRole: ((_role, _opts) => button as Locator) as FrameLocator["getByRole"],
  };

  const frames = (config.urls ?? []).map((url) => ({ url: () => url }));

  return {
    frameLocator: (() => frameLocatorChain as FrameLocator) as Page["frameLocator"],
    frames: () => frames as ReturnType<Page["frames"]>,
  } as unknown as Page;
}

describe("util/stripe-3ds", () => {
  describe("isLive3DSChallenge", () => {
    it("true when status=requires_action AND next_action.type=use_stripe_sdk", () => {
      const pi: StripePaymentIntent = {
        id: "pi_x",
        object: "payment_intent",
        amount: 100,
        currency: "usd",
        status: "requires_action",
        next_action: { type: "use_stripe_sdk" },
        livemode: true,
      };
      expect(isLive3DSChallenge(pi)).toBe(true);
    });

    it("true when next_action.type=redirect_to_url", () => {
      const pi: StripePaymentIntent = {
        id: "pi_x",
        object: "payment_intent",
        amount: 100,
        currency: "usd",
        status: "requires_action",
        next_action: { type: "redirect_to_url" },
        livemode: true,
      };
      expect(isLive3DSChallenge(pi)).toBe(true);
    });

    it("false when status != requires_action", () => {
      const pi: StripePaymentIntent = {
        id: "pi_x",
        object: "payment_intent",
        amount: 100,
        currency: "usd",
        status: "succeeded",
        next_action: { type: "use_stripe_sdk" },
        livemode: true,
      };
      expect(isLive3DSChallenge(pi)).toBe(false);
    });

    it("false when next_action is null", () => {
      const pi: StripePaymentIntent = {
        id: "pi_x",
        object: "payment_intent",
        amount: 100,
        currency: "usd",
        status: "requires_action",
        next_action: null,
        livemode: true,
      };
      expect(isLive3DSChallenge(pi)).toBe(false);
    });
  });

  describe("completeTestMode3DSChallenge", () => {
    it("returns 'completed' when button is ready + clickable (default outcome=complete)", async () => {
      const page = mkMock3DSPage({ buttonReady: true, clickSucceeds: true });
      const result = await completeTestMode3DSChallenge(page, { timeoutMs: 1000 });
      expect(result.status).toBe("completed");
    });

    it("returns 'failed_by_request' when caller asks for outcome=fail", async () => {
      const page = mkMock3DSPage({ buttonReady: true, clickSucceeds: true });
      const result = await completeTestMode3DSChallenge(page, { outcome: "fail", timeoutMs: 1000 });
      expect(result.status).toBe("failed_by_request");
    });

    it("returns 'no_challenge_appeared' when button never becomes visible (timeout-style error)", async () => {
      const page = mkMock3DSPage({ buttonReady: false, waitError: "Timeout waiting for locator" });
      const result = await completeTestMode3DSChallenge(page, { timeoutMs: 500 });
      expect(result.status).toBe("no_challenge_appeared");
    });

    it("returns 'selector_not_found' when wait fails for non-timeout reason", async () => {
      const page = mkMock3DSPage({ buttonReady: false, waitError: "detached frame — not a timeout" });
      const result = await completeTestMode3DSChallenge(page, { timeoutMs: 500 });
      expect(result.status).toBe("selector_not_found");
      if (result.status === "selector_not_found") {
        expect(result.reason).toContain("detached");
      }
    });
  });

  describe("isTestMode3DSModalVisible", () => {
    it("true when a frame URL contains three-ds-2-challenge", async () => {
      const page = mkMock3DSPage({
        buttonReady: false,
        urls: ["https://js.stripe.com/v3/three-ds-2-challenge/xyz"],
      });
      expect(await isTestMode3DSModalVisible(page)).toBe(true);
    });

    it("false when no matching frame URL", async () => {
      const page = mkMock3DSPage({
        buttonReady: false,
        urls: ["https://example.com/"],
      });
      expect(await isTestMode3DSModalVisible(page)).toBe(false);
    });
  });

  describe("buildLive3DSRemediationMessage", () => {
    it("formats the amount in dollars", () => {
      const msg = buildLive3DSRemediationMessage({ payment_intent_id: "pi_live_abc", amount_cents: 105 });
      expect(msg).toContain("pi_live_abc");
      expect(msg).toContain("$1.05");
    });

    it("includes the card fingerprint in the Radar rule when provided", () => {
      const msg = buildLive3DSRemediationMessage({
        payment_intent_id: "pi_x",
        amount_cents: 100,
        card_fingerprint: "card_abc",
      });
      expect(msg).toContain("card_fingerprint = 'card_abc'");
    });

    it("includes a placeholder when fingerprint is unknown", () => {
      const msg = buildLive3DSRemediationMessage({ payment_intent_id: "pi_x", amount_cents: 100 });
      expect(msg).toContain("<your-automation-card-fp>");
    });

    it("includes the Stripe Radar dashboard URL", () => {
      const msg = buildLive3DSRemediationMessage({ payment_intent_id: "pi_x", amount_cents: 100 });
      expect(msg).toContain("https://dashboard.stripe.com/radar/rules");
    });
  });
});
