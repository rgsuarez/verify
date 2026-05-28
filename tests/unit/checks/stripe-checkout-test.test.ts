import type { Browser, BrowserContext, Locator, Page, Request, Response } from "playwright";
import { describe, expect, it } from "vitest";

import { stripeCheckoutTest } from "../../../src/checks/stripe-checkout-test.js";
import type { CheckContext, NetworkEvent } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

interface MockFlowConfig {
  pageUrl?: string;
  /** Should the success_criterion (selector or url) match? */
  successMatches?: boolean;
  /** Selectors that page.locator returns a "visible" element for. */
  visibleSelectors?: Set<string>;
  /** What detectStripeElementType should return — drives via the iframe shape. */
  elementKind?: "card_element" | "payment_element" | "stripe_checkout" | "unknown";
  /** Should the card-number iframe be findable? */
  cardFieldsAvailable?: boolean;
  /** Should the 3DS modal appear? */
  threedsAppears?: boolean;
}

function mkNetworkEventStripeJs(): NetworkEvent {
  return {
    request: {
      url: () => "https://js.stripe.com/v3/",
      resourceType: () => "script",
    } as unknown as Request,
    response: { status: () => 200 } as unknown as Response,
    failed: false,
  };
}

function mkBrowser(config: MockFlowConfig): Browser {
  const visibleSet = config.visibleSelectors ?? new Set<string>();

  // Inner page (the one the check opens fresh)
  const submitButton: Partial<Locator> = {
    waitFor: (async () => undefined) as Locator["waitFor"],
    click: (async () => undefined) as Locator["click"],
  };
  const successLoc: Partial<Locator> = {
    first: () => successLoc as Locator,
    waitFor: (async () => {
      if (!(config.successMatches ?? true)) throw new Error("success criterion not met (timeout)");
    }) as Locator["waitFor"],
  } as Partial<Locator>;
  const innerPage: Partial<Page> = {
    url: () => config.pageUrl ?? "https://x.test/checkout",
    goto: (async () => null) as Page["goto"],
    locator: ((sel: string) => {
      if (visibleSet.has(sel)) return successLoc as Locator;
      // submit-button locator
      if (/submit|Pay|Place order|Complete/.test(sel)) return { first: () => submitButton } as unknown as Locator;
      // generic
      return successLoc as Locator;
    }) as Page["locator"],
    waitForURL: (async () => {
      if (!(config.successMatches ?? true)) throw new Error("URL never matched");
    }) as Page["waitForURL"],
    screenshot: (async () => Buffer.from("fake")) as Page["screenshot"],
    close: (async () => undefined) as Page["close"],
    // detectStripeElementType inspects frames; mock to drive the kind.
    // Each frame also exposes .locator() so fillCardElement can interact.
    frames: () => {
      const fieldLoc: Partial<Locator> = {
        first: () => fieldLoc as Locator,
        waitFor: (async () => {
          if (config.cardFieldsAvailable === false) throw new Error("field never visible");
        }) as Locator["waitFor"],
        fill: (async () => undefined) as Locator["fill"],
      };
      const frameWith = (name: string, fields: string[]) =>
        ({
          name: () => name,
          evaluate: async (_fn: unknown, arg?: unknown) => {
            // Two callers: (a) detect — querySelectorAll(stable-field-name)
            //              (b) findFrameWithField — querySelector("[name=X]")
            if (typeof arg === "string") return fields.includes(arg);
            return fields;
          },
          locator: () => fieldLoc as Locator,
        }) as unknown as ReturnType<Page["frames"]>[number];

      if (config.elementKind === "payment_element") {
        return [frameWith("__privateStripeFrame999", ["cardNumber", "cardExpiry", "cardCvc"])];
      }
      if (config.elementKind === "card_element") {
        return [
          frameWith("__privateStripeFrame1", config.cardFieldsAvailable === false ? [] : ["cardNumber"]),
          frameWith("__privateStripeFrame2", ["cardExpiry"]),
          frameWith("__privateStripeFrame3", ["cardCvc", "postalCode"]),
        ];
      }
      return [];
    },
    // page.frameLocator for fillPaymentElement / 3DS
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    frameLocator: ((_sel: string) => {
      const cardLocator: Partial<Locator> = {
        first: () => cardLocator as Locator,
        waitFor: (async () => {
          if (config.cardFieldsAvailable === false) throw new Error("card field never visible");
        }) as Locator["waitFor"],
        fill: (async () => undefined) as Locator["fill"],
      };
      // Build a chainable mock that returns the same shape for nested frameLocator calls (used by 3DS)
      const chain: Record<string, unknown> = {
        locator: () => cardLocator,
        // For 3DS button via getByRole
        getByRole: () => ({
          waitFor: async () => {
            if (!(config.threedsAppears ?? false)) throw new Error("Timeout waiting for locator");
          },
          click: async () => undefined,
        }),
        last: () => chain,
        frameLocator: () => chain,
      };
      return chain;
    }) as unknown as Page["frameLocator"],
  };

  const innerContext: Partial<BrowserContext> = {
    newPage: (async () => innerPage as Page) as BrowserContext["newPage"],
    close: (async () => undefined) as BrowserContext["close"],
  };

  const browser: Partial<Browser> = {
    newContext: (async () => innerContext as BrowserContext) as Browser["newContext"],
  };
  return browser as Browser;
}

function mkOuterCtx(config: MockFlowConfig & { stripeJsLoaded?: boolean; tempEvidenceDir?: string }): CheckContext {
  const browser = mkBrowser(config);
  const baselinePage: Partial<Page> = {
    url: () => config.pageUrl ?? "https://x.test/checkout",
    context: () => ({ browser: () => browser }) as unknown as BrowserContext,
  };
  const events: NetworkEvent[] = [];
  if (config.stripeJsLoaded ?? true) events.push(mkNetworkEventStripeJs());
  return {
    page: baselinePage as Page,
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: events,
    logger: silentLogger,
    evidenceDir: config.tempEvidenceDir ?? "/tmp",
    now: () => new Date("2026-04-21T10:00:00Z"),
  };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "my-app",
  envs: { prod_portal: { base_url: "https://x.test" } },
  routes: ["/checkout"],
  viewports: ["desktop"],
};

describe("check: stripe-checkout-test", () => {
  it("SKIP when Stripe.js was NOT loaded on this route", async () => {
    const ctx = mkOuterCtx({ stripeJsLoaded: false });
    const result = await stripeCheckoutTest.run(ctx, baseManifest, "/checkout", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues).toHaveLength(0);
  });

  it("SKIP with WARNING when Stripe.js detected but no manifest config", async () => {
    const ctx = mkOuterCtx({});
    const result = await stripeCheckoutTest.run(ctx, baseManifest, "/checkout", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues[0]?.severity).toBe("warning");
    expect(result.issues[0]?.message).toContain("Stripe.js detected");
    expect(result.issues[0]?.message).toContain("expectations.stripe.test_checkout");
  });

  it("SKIP silently when expectations.stripe.test_checkout.enabled === false", async () => {
    const ctx = mkOuterCtx({});
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        stripe: {
          test_checkout: {
            enabled: false,
            route: "/checkout",
            success_criterion: { kind: "selector", value: "x" },
          },
        },
      },
    };
    const result = await stripeCheckoutTest.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues).toHaveLength(0);
  });

  it("SKIP silently when invoked on a route that doesn't match cfg.route", async () => {
    const ctx = mkOuterCtx({});
    const manifest: Manifest = {
      ...baseManifest,
      routes: ["/checkout", "/other"],
      expectations: {
        stripe: {
          test_checkout: {
            route: "/checkout",
            success_criterion: { kind: "selector", value: "[data-testid=success]" },
          },
        },
      },
    };
    // Invoked on /other (mismatched) → SKIP
    const result = await stripeCheckoutTest.run(ctx, manifest, "/other", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("FAIL when Stripe Element kind is unknown (Element never mounts)", async () => {
    const ctx = mkOuterCtx({ elementKind: "unknown" });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        stripe: {
          test_checkout: {
            route: "/checkout",
            success_criterion: { kind: "selector", value: "[data-testid=success]" },
          },
        },
      },
    };
    const result = await stripeCheckoutTest.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("no Stripe Element iframe detected");
  });

  it("FAIL when card number input never appears (Element mounts but field never visible)", async () => {
    const ctx = mkOuterCtx({
      elementKind: "payment_element",
      cardFieldsAvailable: false,
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        stripe: {
          test_checkout: {
            route: "/checkout",
            success_criterion: { kind: "selector", value: "[data-testid=success]" },
          },
        },
      },
    };
    const result = await stripeCheckoutTest.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("FAIL");
    // The card-field-never-visible path triggers either "card number input never appeared"
    // OR a fill error, depending on which mock path fires first.
    const errMsg = result.issues[0]?.message ?? "";
    const matchesEither = /card number input never appeared|failed to fill Stripe Element/.test(errMsg);
    expect(matchesEither).toBe(true);
  });

  it("PASS on a clean Payment Element flow with selector success criterion", async () => {
    const ctx = mkOuterCtx({
      elementKind: "payment_element",
      cardFieldsAvailable: true,
      successMatches: true,
      visibleSelectors: new Set(["[data-testid=success]"]),
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        stripe: {
          test_checkout: {
            route: "/checkout",
            success_criterion: { kind: "selector", value: "[data-testid=success]" },
          },
        },
      },
    };
    const result = await stripeCheckoutTest.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toHaveLength(0);
    expect(result.details?.["element_kind"]).toBe("payment_element");
  });

  it("PASS on Card Element flow with URL success criterion", async () => {
    const ctx = mkOuterCtx({
      elementKind: "card_element",
      cardFieldsAvailable: true,
      successMatches: true,
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        stripe: {
          test_checkout: {
            route: "/checkout",
            success_criterion: { kind: "url", value: "/thank-you" },
          },
        },
      },
    };
    const result = await stripeCheckoutTest.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("PASS");
  });

  it("FAIL when success criterion (selector) not met within timeout", async () => {
    const ctx = mkOuterCtx({
      elementKind: "payment_element",
      cardFieldsAvailable: true,
      successMatches: false,
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        stripe: {
          test_checkout: {
            route: "/checkout",
            success_criterion: { kind: "selector", value: "[data-testid=success]" },
            timeout_ms: 2000,
          },
        },
      },
    };
    const result = await stripeCheckoutTest.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("success criterion");
  });

  it("FAIL when test_card=always_3ds but no 3DS challenge appears", async () => {
    const ctx = mkOuterCtx({
      elementKind: "payment_element",
      cardFieldsAvailable: true,
      threedsAppears: false,
      successMatches: true,
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        stripe: {
          test_checkout: {
            route: "/checkout",
            success_criterion: { kind: "url", value: "/thank-you" },
            test_card: "always_3ds",
          },
        },
      },
    };
    const result = await stripeCheckoutTest.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("always_3ds");
  });

  it("FAIL when decline card reaches success state (negative test inverted)", async () => {
    const ctx = mkOuterCtx({
      elementKind: "payment_element",
      cardFieldsAvailable: true,
      successMatches: true,
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        stripe: {
          test_checkout: {
            route: "/checkout",
            success_criterion: { kind: "url", value: "/thank-you" },
            test_card: "insufficient_funds",
          },
        },
      },
    };
    const result = await stripeCheckoutTest.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("expected the page to reject");
  });

  it("honors suppressions", async () => {
    const ctx = mkOuterCtx({
      elementKind: "unknown",
    });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        stripe: {
          test_checkout: {
            route: "/checkout",
            success_criterion: { kind: "selector", value: "x" },
          },
        },
      },
      suppressions: [
        {
          check_id: "stripe-checkout-test",
          pattern: "no Stripe Element iframe",
          reason: "Stripe Element migration in progress (CHECKOUT-42)",
        },
      ],
    };
    const result = await stripeCheckoutTest.run(ctx, manifest, "/checkout", "desktop");
    // suppression downgrades the issue from the issues[] array; status reflects status of flow
    expect(result.status).toBe("FAIL");
    expect(result.issues).toHaveLength(0);
    expect(result.suppressed_issue_count).toBe(1);
  });

  it("returns ERROR if the Browser is unavailable", async () => {
    const ctx = mkOuterCtx({});
    // Override page.context().browser() to return null
    (ctx.page as unknown as { context: () => { browser: () => null } }).context = () => ({ browser: () => null });
    const manifest: Manifest = {
      ...baseManifest,
      expectations: {
        stripe: {
          test_checkout: {
            route: "/checkout",
            success_criterion: { kind: "selector", value: "x" },
          },
        },
      },
    };
    const result = await stripeCheckoutTest.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("ERROR");
  });
});
