import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Fake Stripe API server. Mocks the endpoints the verify Stripe checks call:
 *   POST /v1/payment_intents          — create PI
 *   POST /v1/payment_intents/{id}/confirm
 *   GET  /v1/payment_intents/{id}     — retrieve (used by pollUntilTerminal)
 *   POST /v1/refunds
 *   GET  /v1/refunds/{id}
 *
 * Returns deterministic responses per scenario. Used by integration tests
 * to drive the full Stripe checkout flow without ever touching real Stripe.
 *
 * Lifetime: started in beforeAll, stopped in afterAll. Single port.
 */

export type FakeStripeScenario =
  /** Happy path: PI succeeds; refund succeeds */
  | "success"
  /** PI requires_action with use_stripe_sdk (live 3DS scenario) */
  | "three_ds_required"
  /** Charge succeeds but refund call returns 500 */
  | "refund_500"
  /** PI requires_payment_method (decline) */
  | "decline";

export interface FakeStripeServerOptions {
  scenario: FakeStripeScenario;
  /** Override the PI id returned. Default "pi_live_fake_xxx". */
  paymentIntentId?: string;
}

export interface FakeStripeServer {
  url: string;
  /** Records of every request made — useful for assertions. */
  calls: ReadonlyArray<{ method: string; path: string; body: string; idempotencyKey?: string }>;
  close: () => Promise<void>;
}

export function startFakeStripeServer(opts: FakeStripeServerOptions): Promise<FakeStripeServer> {
  const calls: Array<{ method: string; path: string; body: string; idempotencyKey?: string }> = [];
  const piId = opts.paymentIntentId ?? "pi_live_fake_xxx";

  return new Promise((resolvePromise, rejectPromise) => {
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        const path = req.url ?? "";
        const method = req.method ?? "GET";
        const idempotencyKey = req.headers["idempotency-key"] as string | undefined;
        const call: { method: string; path: string; body: string; idempotencyKey?: string } = { method, path, body };
        if (idempotencyKey !== undefined) call.idempotencyKey = idempotencyKey;
        calls.push(call);
        respond(res, opts.scenario, method, path, body, piId);
      });
    });
    server.on("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolvePromise({
        url: `http://127.0.0.1:${addr.port}`,
        calls,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

function respond(
  res: ServerResponse,
  scenario: FakeStripeScenario,
  method: string,
  path: string,
  _body: string,
  piId: string,
): void {
  const send = (status: number, json: unknown): void => {
    const body = JSON.stringify(json);
    res.writeHead(status, {
      "content-type": "application/json",
      "request-id": `req_fake_${Math.random().toString(36).slice(2, 8)}`,
    });
    res.end(body);
  };

  // POST /v1/payment_intents — create PI
  if (method === "POST" && path === "/v1/payment_intents") {
    if (scenario === "decline") {
      return send(402, {
        error: {
          type: "card_error",
          code: "card_declined",
          message: "Your card was declined.",
          param: "payment_method",
        },
      });
    }
    return send(200, {
      id: piId,
      object: "payment_intent",
      amount: 100,
      currency: "usd",
      status: scenario === "three_ds_required" ? "requires_action" : "succeeded",
      next_action: scenario === "three_ds_required" ? { type: "use_stripe_sdk" } : null,
      livemode: true,
    });
  }

  // POST /v1/payment_intents/{id}/confirm
  if (method === "POST" && /^\/v1\/payment_intents\/[^/]+\/confirm$/.test(path)) {
    return send(200, {
      id: piId,
      object: "payment_intent",
      amount: 100,
      currency: "usd",
      status: scenario === "three_ds_required" ? "requires_action" : "succeeded",
      next_action: scenario === "three_ds_required" ? { type: "use_stripe_sdk" } : null,
      livemode: true,
    });
  }

  // GET /v1/payment_intents/{id} — retrieve
  if (method === "GET" && /^\/v1\/payment_intents\/[^/]+$/.test(path)) {
    return send(200, {
      id: piId,
      object: "payment_intent",
      amount: 100,
      currency: "usd",
      status: scenario === "three_ds_required" ? "requires_action" : "succeeded",
      next_action: scenario === "three_ds_required" ? { type: "use_stripe_sdk" } : null,
      livemode: true,
    });
  }

  // POST /v1/refunds
  if (method === "POST" && path === "/v1/refunds") {
    if (scenario === "refund_500") {
      return send(500, { error: { message: "Stripe API down (fake)", code: "api_error" } });
    }
    return send(200, {
      id: "re_live_fake_xxx",
      object: "refund",
      amount: 100,
      currency: "usd",
      status: "succeeded",
      payment_intent: piId,
    });
  }

  // GET /v1/refunds/{id}
  if (method === "GET" && /^\/v1\/refunds\/[^/]+$/.test(path)) {
    return send(200, {
      id: "re_live_fake_xxx",
      object: "refund",
      amount: 100,
      currency: "usd",
      status: "succeeded",
      payment_intent: piId,
    });
  }

  // Unknown route
  send(404, { error: { message: `fake-stripe: no handler for ${method} ${path}` } });
}
