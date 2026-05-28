import { describe, expect, it, vi } from "vitest";

import {
  confirmPaymentIntent,
  createPaymentIntent,
  createRefund,
  pollUntilTerminal,
  refundIdempotencyKey,
  retrievePaymentIntent,
  retrieveRefund,
  StripeApiError,
} from "../../src/util/stripe-client.js";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function recordingFetch(
  responses: Array<{ status: number; body: unknown }>,
): { fetchImpl: typeof fetch; calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  let i = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers !== undefined) {
      const h = init.headers as Record<string, string>;
      for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
    }
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : "",
    });
    const res = responses[i] ?? responses[responses.length - 1]!;
    i += 1;
    return new Response(JSON.stringify(res.body), {
      status: res.status,
      headers: { "request-id": "req_test_xxx", "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const TEST_KEY = "sk_test_dummy";

describe("util/stripe-client", () => {
  describe("createPaymentIntent", () => {
    it("POSTs to /v1/payment_intents with bearer auth + form-encoded body", async () => {
      const { fetchImpl, calls } = recordingFetch([
        {
          status: 200,
          body: { id: "pi_test_xxx", object: "payment_intent", amount: 100, currency: "usd", status: "requires_payment_method", livemode: false },
        },
      ]);

      const pi = await createPaymentIntent(
        { amount: 100, currency: "usd", payment_method: "pm_card_visa", confirm: true },
        { secretKey: TEST_KEY, fetchImpl },
      );

      expect(pi.id).toBe("pi_test_xxx");
      expect(calls[0]?.url).toBe("https://api.stripe.com/v1/payment_intents");
      expect(calls[0]?.method).toBe("POST");
      expect(calls[0]?.headers["authorization"]).toBe(`Bearer ${TEST_KEY}`);
      expect(calls[0]?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(calls[0]?.body).toContain("amount=100");
      expect(calls[0]?.body).toContain("currency=usd");
      expect(calls[0]?.body).toContain("payment_method=pm_card_visa");
      expect(calls[0]?.body).toContain("confirm=true");
    });

    it("includes Idempotency-Key header when provided", async () => {
      const { fetchImpl, calls } = recordingFetch([
        { status: 200, body: { id: "pi_x", object: "payment_intent", amount: 100, currency: "usd", status: "succeeded", livemode: false } },
      ]);
      await createPaymentIntent({ amount: 100, currency: "usd" }, { secretKey: TEST_KEY, fetchImpl }, "abc-123");
      expect(calls[0]?.headers["idempotency-key"]).toBe("abc-123");
    });

    it("encodes metadata as metadata[k]=v", async () => {
      const { fetchImpl, calls } = recordingFetch([
        { status: 200, body: { id: "pi_x", object: "payment_intent", amount: 100, currency: "usd", status: "succeeded", livemode: false } },
      ]);
      await createPaymentIntent(
        { amount: 100, currency: "usd", metadata: { project: "verify", run: "abc" } },
        { secretKey: TEST_KEY, fetchImpl },
      );
      expect(calls[0]?.body).toContain("metadata%5Bproject%5D=verify");
      expect(calls[0]?.body).toContain("metadata%5Brun%5D=abc");
    });

    it("uses custom apiBase when provided", async () => {
      const { fetchImpl, calls } = recordingFetch([
        { status: 200, body: { id: "pi_x", object: "payment_intent", amount: 100, currency: "usd", status: "succeeded", livemode: false } },
      ]);
      await createPaymentIntent(
        { amount: 100, currency: "usd" },
        { secretKey: TEST_KEY, fetchImpl, apiBase: "http://127.0.0.1:9999" },
      );
      expect(calls[0]?.url).toBe("http://127.0.0.1:9999/v1/payment_intents");
    });
  });

  describe("retrievePaymentIntent", () => {
    it("GETs the right URL", async () => {
      const { fetchImpl, calls } = recordingFetch([
        { status: 200, body: { id: "pi_test_xxx", object: "payment_intent", amount: 100, currency: "usd", status: "succeeded", livemode: false } },
      ]);
      const pi = await retrievePaymentIntent("pi_test_xxx", { secretKey: TEST_KEY, fetchImpl });
      expect(pi.id).toBe("pi_test_xxx");
      expect(calls[0]?.method).toBe("GET");
      expect(calls[0]?.url).toBe("https://api.stripe.com/v1/payment_intents/pi_test_xxx");
    });
  });

  describe("confirmPaymentIntent", () => {
    it("POSTs to /v1/payment_intents/{id}/confirm with payment_method", async () => {
      const { fetchImpl, calls } = recordingFetch([
        { status: 200, body: { id: "pi_test_xxx", object: "payment_intent", amount: 100, currency: "usd", status: "succeeded", livemode: false } },
      ]);
      await confirmPaymentIntent(
        "pi_test_xxx",
        { payment_method: "pm_card_visa" },
        { secretKey: TEST_KEY, fetchImpl },
      );
      expect(calls[0]?.url).toBe("https://api.stripe.com/v1/payment_intents/pi_test_xxx/confirm");
      expect(calls[0]?.body).toContain("payment_method=pm_card_visa");
    });
  });

  describe("createRefund", () => {
    it("POSTs to /v1/refunds with payment_intent + reason", async () => {
      const { fetchImpl, calls } = recordingFetch([
        { status: 200, body: { id: "re_test_xxx", object: "refund", amount: 100, currency: "usd", status: "succeeded", payment_intent: "pi_test_xxx" } },
      ]);
      const r = await createRefund(
        { payment_intent: "pi_test_xxx", reason: "requested_by_customer" },
        { secretKey: TEST_KEY, fetchImpl },
        "verify-refund-pi_test_xxx-1",
      );
      expect(r.id).toBe("re_test_xxx");
      expect(calls[0]?.body).toContain("payment_intent=pi_test_xxx");
      expect(calls[0]?.body).toContain("reason=requested_by_customer");
      expect(calls[0]?.headers["idempotency-key"]).toBe("verify-refund-pi_test_xxx-1");
    });

    it("throws when neither payment_intent nor charge supplied", async () => {
      const { fetchImpl } = recordingFetch([{ status: 200, body: {} }]);
      await expect(createRefund({}, { secretKey: TEST_KEY, fetchImpl })).rejects.toThrow(/payment_intent or charge/i);
    });

    it("supports partial-amount refunds", async () => {
      const { fetchImpl, calls } = recordingFetch([
        { status: 200, body: { id: "re_x", object: "refund", amount: 50, currency: "usd", status: "succeeded" } },
      ]);
      await createRefund({ payment_intent: "pi_x", amount: 50 }, { secretKey: TEST_KEY, fetchImpl });
      expect(calls[0]?.body).toContain("amount=50");
    });
  });

  describe("retrieveRefund", () => {
    it("GETs the right URL", async () => {
      const { fetchImpl, calls } = recordingFetch([
        { status: 200, body: { id: "re_xxx", object: "refund", amount: 100, currency: "usd", status: "pending" } },
      ]);
      const r = await retrieveRefund("re_xxx", { secretKey: TEST_KEY, fetchImpl });
      expect(r.status).toBe("pending");
      expect(calls[0]?.url).toBe("https://api.stripe.com/v1/refunds/re_xxx");
    });
  });

  describe("error handling", () => {
    it("throws StripeApiError on 4xx with parsed Stripe error fields", async () => {
      const { fetchImpl } = recordingFetch([
        {
          status: 402,
          body: {
            error: {
              type: "card_error",
              code: "card_declined",
              message: "Your card was declined.",
              param: "payment_method",
            },
          },
        },
      ]);
      try {
        await createPaymentIntent({ amount: 100, currency: "usd" }, { secretKey: TEST_KEY, fetchImpl });
        expect.fail("should have thrown");
      } catch (e) {
        const err = e as StripeApiError;
        expect(err).toBeInstanceOf(StripeApiError);
        expect(err.status).toBe(402);
        expect(err.stripe_code).toBe("card_declined");
        expect(err.stripe_type).toBe("card_error");
        expect(err.param).toBe("payment_method");
        expect(err.message).toBe("Your card was declined.");
        expect(err.request_id).toBe("req_test_xxx");
      }
    });

    it("throws StripeApiError on non-JSON body", async () => {
      const fetchImpl = (async (): Promise<Response> => {
        return new Response("<html>503 Service Unavailable</html>", { status: 503, headers: { "request-id": "req_x" } });
      }) as typeof fetch;
      await expect(createPaymentIntent({ amount: 100, currency: "usd" }, { secretKey: TEST_KEY, fetchImpl })).rejects.toMatchObject({
        name: "StripeApiError",
        status: 503,
      });
    });
  });

  describe("pollUntilTerminal", () => {
    it("returns immediately when first response is succeeded", async () => {
      const { fetchImpl, calls } = recordingFetch([
        { status: 200, body: { id: "pi_x", object: "payment_intent", amount: 100, currency: "usd", status: "succeeded", livemode: false } },
      ]);
      const pi = await pollUntilTerminal("pi_x", { secretKey: TEST_KEY, fetchImpl });
      expect(pi.status).toBe("succeeded");
      expect(calls.length).toBe(1);
    });

    it("polls until terminal status is reached", async () => {
      const { fetchImpl, calls } = recordingFetch([
        { status: 200, body: { id: "pi_x", object: "payment_intent", amount: 100, currency: "usd", status: "processing", livemode: false } },
        { status: 200, body: { id: "pi_x", object: "payment_intent", amount: 100, currency: "usd", status: "processing", livemode: false } },
        { status: 200, body: { id: "pi_x", object: "payment_intent", amount: 100, currency: "usd", status: "succeeded", livemode: false } },
      ]);
      const pi = await pollUntilTerminal("pi_x", { secretKey: TEST_KEY, fetchImpl, maxWaitMs: 10_000 });
      expect(pi.status).toBe("succeeded");
      expect(calls.length).toBe(3);
    }, 15_000);

    it("returns the last-known state on timeout (no infinite loop)", async () => {
      const { fetchImpl } = recordingFetch([
        { status: 200, body: { id: "pi_x", object: "payment_intent", amount: 100, currency: "usd", status: "processing", livemode: false } },
      ]);
      const pi = await pollUntilTerminal("pi_x", { secretKey: TEST_KEY, fetchImpl, maxWaitMs: 100 });
      expect(pi.status).toBe("processing");
    });
  });

  describe("refundIdempotencyKey", () => {
    it("is deterministic for the same inputs", () => {
      expect(refundIdempotencyKey("pi_x", 1)).toBe("verify-refund-pi_x-1");
      expect(refundIdempotencyKey("pi_x", 1)).toBe("verify-refund-pi_x-1");
    });
    it("varies by attempt number", () => {
      expect(refundIdempotencyKey("pi_x", 1)).not.toBe(refundIdempotencyKey("pi_x", 2));
    });
  });

  void vi; // appease unused-import
});
