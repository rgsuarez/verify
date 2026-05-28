import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  Browser,
  BrowserContext,
  Locator,
  Page,
  Request,
  Response as PlaywrightResponse,
} from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { stripeCheckoutLive } from "../../../src/checks/stripe-checkout-live.js";
import type { CheckContext, NetworkEvent } from "../../../src/checks/types.js";
import type { Manifest, StripeLiveCheckoutExpectation } from "../../../src/schemas.js";
import {
  appendCharge,
  type ChargeEntry,
  readAllEntries,
} from "../../../src/util/stripe-audit-log.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

let workdir: string;
let originalCwd: string;

beforeEach(async () => {
  originalCwd = process.cwd();
  workdir = await mkdtemp(join(tmpdir(), "verify-stripe-live-"));
  process.chdir(workdir);
});

afterEach(async () => {
  process.chdir(originalCwd);
  await rm(workdir, { recursive: true, force: true });
});

interface MockConfig {
  pageUrl?: string;
  successMatches?: boolean;
  cardFieldsAvailable?: boolean;
  /** True iff the page handler observes a Stripe API response from which a PI id can be extracted */
  observePiInPage?: boolean;
  observedPiId?: string;
}

function mkNetworkEventStripeJs(): NetworkEvent {
  return {
    request: { url: () => "https://js.stripe.com/v3/", resourceType: () => "script" } as unknown as Request,
    response: { status: () => 200 } as unknown as PlaywrightResponse,
    failed: false,
  };
}

function mkBrowser(config: MockConfig): Browser {
  const fieldLoc: Partial<Locator> = {
    first: () => fieldLoc as Locator,
    waitFor: (async () => {
      if (config.cardFieldsAvailable === false) throw new Error("not visible");
    }) as Locator["waitFor"],
    fill: (async () => undefined) as Locator["fill"],
  };
  const submitButton: Partial<Locator> = {
    waitFor: (async () => undefined) as Locator["waitFor"],
    click: (async () => undefined) as Locator["click"],
  };
  const successLoc: Partial<Locator> = {
    first: () => successLoc as Locator,
    waitFor: (async () => {
      if (!(config.successMatches ?? true)) throw new Error("not met");
    }) as Locator["waitFor"],
  };

  const responseHandlers: Array<(res: { url: () => string }) => void> = [];

  /* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment */
  const innerPage: Partial<Page> = {
    url: () => config.pageUrl ?? "https://x.test/checkout",
    goto: (async () => null) as Page["goto"],
    on: ((event: string, handler: (res: { url: () => string }) => void) => {
      if (event === "response") {
        responseHandlers.push(handler);
        // Immediately fire a fake Stripe PI response if configured
        if (config.observePiInPage === true) {
          // Microtask to mimic real event delivery
          queueMicrotask(() => {
            handler({
              url: () => `https://api.stripe.com/v1/payment_intents/${config.observedPiId ?? "pi_live_observed"}`,
            });
          });
        }
      }
      return innerPage as Page;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any,
    locator: ((sel: string) => {
      if (/submit|Pay|Place order|Complete/.test(sel)) return { first: () => submitButton } as unknown as Locator;
      return successLoc as Locator;
    }) as Page["locator"],
    waitForURL: (async () => {
      if (!(config.successMatches ?? true)) throw new Error("URL never matched");
    }) as Page["waitForURL"],
    screenshot: (async () => Buffer.from("fake")) as Page["screenshot"],
    close: (async () => undefined) as Page["close"],
    frames: () => {
      const frameWith = (name: string, fields: string[]) =>
        ({
          name: () => name,
          evaluate: async (_fn: unknown, arg?: unknown) => {
            if (typeof arg === "string") return fields.includes(arg);
            return fields;
          },
          locator: () => fieldLoc as Locator,
        }) as unknown as ReturnType<Page["frames"]>[number];
      return [frameWith("__privateStripeFrame999", ["cardNumber", "cardExpiry", "cardCvc", "postalCode"])];
    },
    frameLocator: ((_sel: string) => {
      const chain: Record<string, unknown> = {
        locator: () => fieldLoc as Locator,
        getByRole: () => ({
          waitFor: async () => {
            throw new Error("Timeout waiting for locator");
          },
          click: async () => undefined,
        }),
        last: () => chain,
        frameLocator: () => chain,
      };
      return chain;
    }) as unknown as Page["frameLocator"],
  };
  /* eslint-enable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment */

  const innerContext: Partial<BrowserContext> = {
    newPage: (async () => innerPage as Page) as BrowserContext["newPage"],
    close: (async () => undefined) as BrowserContext["close"],
  };
  return { newContext: (async () => innerContext as BrowserContext) as Browser["newContext"] } as Browser;
}

function mkOuterCtx(config: MockConfig & { allowLivePayments?: boolean }): CheckContext {
  const browser = mkBrowser(config);
  const baselinePage: Partial<Page> = {
    url: () => config.pageUrl ?? "https://x.test/checkout",
    context: () => ({ browser: () => browser }) as unknown as BrowserContext,
  };
  return {
    page: baselinePage as Page,
    consoleMessages: [],
    consoleEvents: [],
    firstInteractionAt: null,
    markInteraction: () => {},
    networkEvents: [mkNetworkEventStripeJs()],
    logger: silentLogger,
    evidenceDir: workdir,
    now: () => new Date("2026-04-21T10:00:00Z"),
    ...(config.allowLivePayments === true ? { allowLivePayments: true } : {}),
  };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "demo-project",
  envs: { prod_portal: { base_url: "https://x.test" } },
  routes: ["/checkout"],
  viewports: ["desktop"],
};

const DEFAULT_AUTOMATION_CARD_JSON = JSON.stringify({
  number: "4242424242424242",
  exp_month: 12,
  exp_year: 2034,
  cvc: "123",
  postal: "12345",
});

function mkLiveManifest(overrides: Partial<StripeLiveCheckoutExpectation> = {}): Manifest {
  return {
    ...baseManifest,
    expectations: {
      stripe: {
        live_checkout: {
          enabled: true,
          route: "/checkout",
          success_criterion: { kind: "url", value: "/thank-you" },
          cost_cents_max: 500,
          secret_key: "sk_live_dummy",
          automation_card: DEFAULT_AUTOMATION_CARD_JSON,
          ...overrides,
        },
      },
    },
  };
}

/**
 * Mock the global fetch. Only Stripe API calls are required.
 *  - POST stripe.com/v1/refunds         returns a refund object (status varies)
 *  - GET stripe.com/v1/payment_intents  returns a PI in succeeded state (default)
 */
function mockGlobalFetch(opts: {
  refundStatus?: "succeeded" | "pending" | "failed";
  refundFailWith?: { status: number; code: string; message: string };
  piStatus?: "succeeded" | "requires_action" | "requires_payment_method";
  piNextAction?: { type: string };
} = {}): typeof fetch {
  const orig = global.fetch;
  /* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
  global.fetch = (async (input: any, init?: RequestInit): Promise<Response> => {
    const url: string = typeof input === "string" ? input : input instanceof URL ? input.href : (input.url as string);
    const method = init?.method ?? "GET";

    if (/api\.stripe\.com\/v1\/refunds/.test(url) && method === "POST") {
      if (opts.refundFailWith !== undefined) {
        return new Response(
          JSON.stringify({ error: { message: opts.refundFailWith.message, code: opts.refundFailWith.code } }),
          { status: opts.refundFailWith.status, headers: { "request-id": "req_x" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "re_live_xxx",
          object: "refund",
          amount: 100,
          currency: "usd",
          status: opts.refundStatus ?? "succeeded",
          payment_intent: "pi_live_observed",
        }),
        { status: 200, headers: { "request-id": "req_y" } },
      );
    }
    if (/api\.stripe\.com\/v1\/payment_intents\//.test(url) && method === "GET") {
      return new Response(
        JSON.stringify({
          id: "pi_live_observed",
          object: "payment_intent",
          amount: 100,
          currency: "usd",
          status: opts.piStatus ?? "succeeded",
          ...(opts.piNextAction !== undefined ? { next_action: opts.piNextAction } : {}),
          livemode: true,
        }),
        { status: 200 },
      );
    }
    // Fallback — succeed with empty body
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  /* eslint-enable */
  return orig;
}

function restoreFetch(orig: typeof fetch): void {
  global.fetch = orig;
}

describe("check: stripe-checkout-live", () => {
  it("SKIP silently when stripe.live_checkout is not declared", async () => {
    const ctx = mkOuterCtx({ allowLivePayments: true });
    const result = await stripeCheckoutLive.run(ctx, baseManifest, "/checkout", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues).toHaveLength(0);
  });

  it("SKIP silently when enabled !== true", async () => {
    const ctx = mkOuterCtx({ allowLivePayments: true });
    const manifest = mkLiveManifest({ enabled: false });
    const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("SKIP with WARNING when --allow-live-payments is NOT set", async () => {
    const ctx = mkOuterCtx({ allowLivePayments: false });
    const manifest = mkLiveManifest();
    const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues[0]?.severity).toBe("warning");
    expect(result.issues[0]?.message).toContain("--allow-live-payments");
  });

  it("SKIP silently when invoked on non-matching route", async () => {
    const ctx = mkOuterCtx({ allowLivePayments: true });
    const manifest = mkLiveManifest();
    const result = await stripeCheckoutLive.run(ctx, manifest, "/other", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("ERROR when cost_cents > cost_cents_max (config violation)", async () => {
    const ctx = mkOuterCtx({ allowLivePayments: true });
    const manifest = mkLiveManifest({ cost_cents: 1000, cost_cents_max: 500 });
    const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("ERROR");
    expect(result.issues[0]?.message).toContain("> cost_cents_max");
  });

  it("FAILs when automation_card is malformed JSON", async () => {
    const orig = mockGlobalFetch();
    try {
      const ctx = mkOuterCtx({ allowLivePayments: true });
      const manifest = mkLiveManifest({ automation_card: "not-json" });
      const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
      expect(result.status).toBe("FAIL");
      expect(result.issues[0]?.message).toContain("failed to fetch credentials");
    } finally {
      restoreFetch(orig);
    }
  });

  it("SKIPs (rate-limited) when last live charge was within rate_limit_hours", async () => {
    await appendCharge(
      {
        ts: new Date().toISOString(),
        mode: "live",
        project: "demo-project",
        env: "prod_portal",
        route: "/checkout",
        payment_intent: "pi_live_recent",
        amount_cents: 100,
        currency: "usd",
        refund: null,
        refund_status: null,
        refund_attempted: 0,
        refund_failure_reason: null,
        agent_session: "verify-prior",
      },
      workdir,
    );

    const orig = mockGlobalFetch();
    try {
      const ctx = mkOuterCtx({ allowLivePayments: true });
      const manifest = mkLiveManifest();
      const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
      expect(result.status).toBe("SKIP");
      expect(result.issues[0]?.message).toContain("rate-limited");
    } finally {
      restoreFetch(orig);
    }
  });

  it("PASS on a successful live charge + refund flow", async () => {
    const orig = mockGlobalFetch({ refundStatus: "succeeded", piStatus: "succeeded" });
    try {
      const ctx = mkOuterCtx({
        allowLivePayments: true,
        observePiInPage: true,
        observedPiId: "pi_live_observed",
        successMatches: true,
        cardFieldsAvailable: true,
      });
      const manifest = mkLiveManifest();
      const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
      expect(result.status).toBe("PASS");
      const entries = await readAllEntries(workdir);
      expect(entries.length).toBe(2);
      expect(entries[0]?.refund).toBeNull();
      expect(entries[1]?.refund).toBe("re_live_xxx");
    } finally {
      restoreFetch(orig);
    }
  });

  it("FAILs when refund call returns non-2xx (charge succeeded, refund failed) — loud stderr signal, no swallow", async () => {
    const orig = mockGlobalFetch({
      piStatus: "succeeded",
      refundFailWith: { status: 500, code: "api_error", message: "Stripe API down" },
    });
    const stderrWritten: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrWritten.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      const ctx = mkOuterCtx({
        allowLivePayments: true,
        observePiInPage: true,
        observedPiId: "pi_live_observed",
        successMatches: true,
        cardFieldsAvailable: true,
      });
      const manifest = mkLiveManifest();
      const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
      expect(result.status).toBe("FAIL");
      expect(result.issues[0]?.message).toContain("REFUND FAILED");
      // Loud stderr signal — required when refund fails (real-money risk).
      const stderrBlob = stderrWritten.join("");
      expect(stderrBlob).toContain("REFUND FAILED");
      // Audit log preserves the failure
      const entries = await readAllEntries(workdir);
      expect(entries.length).toBe(2);
      expect(entries[1]?.refund).toBeNull();
      expect(entries[1]?.refund_status).toBe("failed");
      expect(entries[1]?.refund_attempted).toBe(1);
    } finally {
      process.stderr.write = origStderrWrite;
      restoreFetch(orig);
    }
  });

  it("FAILs gracefully on live 3DS challenge with operator remediation message", async () => {
    const orig = mockGlobalFetch({
      piStatus: "requires_action",
      piNextAction: { type: "use_stripe_sdk" },
    });
    try {
      const ctx = mkOuterCtx({
        allowLivePayments: true,
        observePiInPage: true,
        observedPiId: "pi_live_observed",
        successMatches: true,
        cardFieldsAvailable: true,
      });
      const manifest = mkLiveManifest();
      const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
      expect(result.status).toBe("FAIL");
      const msg = result.issues[0]?.message ?? "";
      expect(msg).toContain("3DS");
      expect(msg).toContain("Stripe Radar");
      expect(msg).toContain("dashboard.stripe.com/radar/rules");
    } finally {
      restoreFetch(orig);
    }
  });

  it("FAILs when payment was submitted but no PaymentIntent could be observed", async () => {
    const orig = mockGlobalFetch({ piStatus: "succeeded" });
    try {
      const ctx = mkOuterCtx({
        allowLivePayments: true,
        observePiInPage: false, // never observed, fallback returns null
        successMatches: true,
        cardFieldsAvailable: true,
      });
      const manifest = mkLiveManifest();
      const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
      expect(result.status).toBe("FAIL");
      const msg = result.issues[0]?.message ?? "";
      const matches = /couldn't capture payment_intent_id|no payment_intent observed/.test(msg);
      expect(matches).toBe(true);
    } finally {
      restoreFetch(orig);
    }
  });

  it("PRE-FLIGHT: refunds an unrefunded charge from a prior run BEFORE proceeding", async () => {
    const oldTs = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    await appendCharge(
      {
        ts: oldTs,
        mode: "live",
        project: "demo-project",
        env: "prod_portal",
        route: "/checkout",
        payment_intent: "pi_live_orphan",
        amount_cents: 100,
        currency: "usd",
        refund: null,
        refund_status: null,
        refund_attempted: 0,
        refund_failure_reason: null,
        agent_session: "verify-prior",
      } as ChargeEntry,
      workdir,
    );

    const orig = mockGlobalFetch({ refundStatus: "succeeded", piStatus: "succeeded" });
    try {
      const ctx = mkOuterCtx({
        allowLivePayments: true,
        observePiInPage: true,
        observedPiId: "pi_live_new",
        successMatches: true,
        cardFieldsAvailable: true,
      });
      const manifest = mkLiveManifest();
      const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
      expect(result.status).toBe("PASS");
      expect(result.details?.["preflight_recovered_refunds"]).toBe(1);
      const entries = await readAllEntries(workdir);
      expect(entries.length).toBe(4);
    } finally {
      restoreFetch(orig);
    }
  });

  it("PRE-FLIGHT: exhausted-attempt refund failure → ERROR status + stderr log (no silent swallow)", async () => {
    // Pre-seed the audit log with an entry already at MAX_REFUND_ATTEMPTS - 1.
    // The next attempt will fail (we'll mock refunds to fail) and push it over
    // the threshold → preflight reports stillFailed.length > 0 → ERROR.
    const oldTs = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    await appendCharge(
      {
        ts: oldTs,
        mode: "live",
        project: "demo-project",
        env: "prod_portal",
        route: "/checkout",
        payment_intent: "pi_live_persistently_unrefundable",
        amount_cents: 100,
        currency: "usd",
        refund: null,
        refund_status: "failed",
        refund_attempted: 2, // MAX - 1 — next failure exhausts the budget
        refund_failure_reason: "previous attempts failed",
        agent_session: "verify-prior",
      },
      workdir,
    );

    const orig = mockGlobalFetch({
      refundFailWith: { status: 500, code: "api_error", message: "Stripe API persistently down" },
    });
    const stderrWritten: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrWritten.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;

    try {
      const ctx = mkOuterCtx({
        allowLivePayments: true,
        observePiInPage: true,
        observedPiId: "pi_live_new",
        successMatches: true,
        cardFieldsAvailable: true,
      });
      const manifest = mkLiveManifest();
      const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
      expect(result.status).toBe("ERROR");
      const stderrBlob = stderrWritten.join("");
      expect(stderrBlob).toContain("REFUND FAILED");
      expect(stderrBlob).toContain("pi_live_persistently_unrefundable");
    } finally {
      process.stderr.write = origStderrWrite;
      restoreFetch(orig);
    }
  });

  it("honors suppressions on the --allow-live-payments warning", async () => {
    const ctx = mkOuterCtx({ allowLivePayments: false });
    const manifest: Manifest = {
      ...mkLiveManifest(),
      suppressions: [
        {
          check_id: "stripe-checkout-live",
          pattern: "--allow-live-payments",
          reason: "intentional CI skip — live payments operator-only",
        },
      ],
    };
    const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues).toHaveLength(0);
    expect(result.suppressed_issue_count).toBe(1);
  });

  it("ERRORs if the Browser is unavailable", async () => {
    const orig = mockGlobalFetch();
    try {
      const ctx = mkOuterCtx({ allowLivePayments: true });
      (ctx.page as unknown as { context: () => { browser: () => null } }).context = () => ({ browser: () => null });
      const manifest = mkLiveManifest();
      const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
      expect(result.status).toBe("ERROR");
    } finally {
      restoreFetch(orig);
    }
  });

  it("rate-limit allows new charge once the cooldown has elapsed", async () => {
    const ts = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await appendCharge(
      {
        ts,
        mode: "live",
        project: "demo-project",
        env: "prod_portal",
        route: "/checkout",
        payment_intent: "pi_live_old",
        amount_cents: 100,
        currency: "usd",
        refund: "re_old",
        refund_status: "succeeded",
        refund_attempted: 1,
        refund_failure_reason: null,
        agent_session: "verify-prior",
      },
      workdir,
    );
    const orig = mockGlobalFetch({ refundStatus: "succeeded", piStatus: "succeeded" });
    try {
      const ctx = mkOuterCtx({
        allowLivePayments: true,
        observePiInPage: true,
        observedPiId: "pi_live_new",
        successMatches: true,
        cardFieldsAvailable: true,
      });
      const manifest = mkLiveManifest();
      const result = await stripeCheckoutLive.run(ctx, manifest, "/checkout", "desktop");
      expect(result.status).toBe("PASS");
    } finally {
      restoreFetch(orig);
    }
  });

  void vi;
});
