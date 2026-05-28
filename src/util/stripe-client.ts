import { withInfraRetry, type RetryBudget } from "./retry.js";

/**
 * Minimal Stripe API client. No SDK dependency — Node 20+ built-in fetch
 * + URL-encoded form bodies (Stripe's API requirement; not JSON).
 *
 * Why no SDK: the Stripe Node SDK is ~150 KB of object-oriented surface
 * for what we actually need: 5 endpoints, all called with bearer auth and
 * URL-encoded form bodies. Hand-rolled keeps the install size small and
 * the dependency surface zero.
 *
 * Reference URLs:
 *   https://docs.stripe.com/api
 *   https://docs.stripe.com/api/payment_intents
 *   https://docs.stripe.com/api/refunds
 *   https://docs.stripe.com/api/idempotent_requests
 *   https://docs.stripe.com/rate-limits
 */

const DEFAULT_API_BASE = "https://api.stripe.com";

export interface StripeClientOptions {
  /** Stripe secret key — `sk_test_...` or `sk_live_...`. Required. */
  secretKey: string;
  /** API base override (used by integration-test fake server). */
  apiBase?: string;
  /** Shared retry budget across all calls in this run. */
  retryBudget?: RetryBudget;
  /** Override fetch (for unit tests). */
  fetchImpl?: typeof fetch;
}

export interface StripePaymentIntent {
  id: string;
  object: "payment_intent";
  amount: number;
  currency: string;
  status:
    | "requires_payment_method"
    | "requires_confirmation"
    | "requires_action"
    | "processing"
    | "requires_capture"
    | "succeeded"
    | "canceled";
  client_secret?: string;
  next_action?: { type?: string; redirect_to_url?: { url?: string } } | null;
  latest_charge?: string | null;
  payment_method?: string | null;
  metadata?: Record<string, string>;
  livemode: boolean;
}

export interface StripeRefund {
  id: string;
  object: "refund";
  amount: number;
  currency: string;
  status: "pending" | "succeeded" | "failed" | "canceled" | "requires_action";
  payment_intent?: string | null;
  charge?: string | null;
  reason?: string | null;
  failure_reason?: string | null;
}

export class StripeApiError extends Error {
  override name = "StripeApiError";
  constructor(
    message: string,
    public status: number,
    public stripe_code?: string,
    public stripe_type?: string,
    public param?: string,
    public request_id?: string,
  ) {
    super(message);
  }
}

/**
 * Internal POST helper. Stripe requires application/x-www-form-urlencoded.
 */
async function stripePost<T>(
  endpoint: string,
  body: URLSearchParams,
  opts: StripeClientOptions,
  idempotencyKey?: string,
): Promise<T> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const apiBase = opts.apiBase ?? DEFAULT_API_BASE;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.secretKey}`,
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (idempotencyKey !== undefined) {
    headers["Idempotency-Key"] = idempotencyKey;
  }
  const retryOpts = opts.retryBudget !== undefined ? { budget: opts.retryBudget } : {};
  const res = await withInfraRetry(
    () =>
      fetchFn(`${apiBase}${endpoint}`, {
        method: "POST",
        headers,
        body: body.toString(),
      }),
    { label: `stripe.POST ${endpoint}`, ...retryOpts },
  );
  return parseStripeResponse<T>(res, endpoint);
}

async function stripeGet<T>(endpoint: string, opts: StripeClientOptions): Promise<T> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const apiBase = opts.apiBase ?? DEFAULT_API_BASE;
  const retryOpts = opts.retryBudget !== undefined ? { budget: opts.retryBudget } : {};
  const res = await withInfraRetry(
    () =>
      fetchFn(`${apiBase}${endpoint}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${opts.secretKey}` },
      }),
    { label: `stripe.GET ${endpoint}`, ...retryOpts },
  );
  return parseStripeResponse<T>(res, endpoint);
}

interface StripeErrorBody {
  error?: {
    type?: string;
    code?: string;
    message?: string;
    param?: string;
    request_log_url?: string;
  };
}

async function parseStripeResponse<T>(res: Response, endpoint: string): Promise<T> {
  const requestId = res.headers.get("request-id") ?? undefined;
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new StripeApiError(
      `Stripe ${endpoint} returned non-JSON: ${text.slice(0, 200)}`,
      res.status,
      undefined,
      undefined,
      undefined,
      requestId,
    );
  }
  if (!res.ok) {
    const errBody = parsed as StripeErrorBody;
    throw new StripeApiError(
      errBody.error?.message ?? `Stripe ${endpoint} returned HTTP ${res.status}`,
      res.status,
      errBody.error?.code,
      errBody.error?.type,
      errBody.error?.param,
      requestId,
    );
  }
  return parsed as T;
}

// ─── PaymentIntents ──────────────────────────────────────────────────

export interface CreatePaymentIntentInput {
  amount: number; // in smallest currency unit (cents for USD)
  currency: string; // ISO-4217 lower-case e.g. "usd"
  payment_method_types?: string[];
  payment_method?: string; // pm_xxx token if known
  confirm?: boolean;
  receipt_email?: string;
  metadata?: Record<string, string>;
  /** Auto-confirm using a Stripe-provided test PaymentMethod token. */
  confirmation_token?: string;
}

export async function createPaymentIntent(
  input: CreatePaymentIntentInput,
  opts: StripeClientOptions,
  idempotencyKey?: string,
): Promise<StripePaymentIntent> {
  const body = new URLSearchParams();
  body.set("amount", String(input.amount));
  body.set("currency", input.currency);
  for (const t of input.payment_method_types ?? ["card"]) {
    body.append("payment_method_types[]", t);
  }
  if (input.payment_method !== undefined) body.set("payment_method", input.payment_method);
  if (input.confirm !== undefined) body.set("confirm", String(input.confirm));
  if (input.receipt_email !== undefined) body.set("receipt_email", input.receipt_email);
  for (const [k, v] of Object.entries(input.metadata ?? {})) {
    body.set(`metadata[${k}]`, v);
  }
  if (input.confirmation_token !== undefined) body.set("confirmation_token", input.confirmation_token);
  return stripePost<StripePaymentIntent>("/v1/payment_intents", body, opts, idempotencyKey);
}

export async function retrievePaymentIntent(id: string, opts: StripeClientOptions): Promise<StripePaymentIntent> {
  return stripeGet<StripePaymentIntent>(`/v1/payment_intents/${encodeURIComponent(id)}`, opts);
}

export async function confirmPaymentIntent(
  id: string,
  input: { payment_method?: string; return_url?: string } | undefined,
  opts: StripeClientOptions,
  idempotencyKey?: string,
): Promise<StripePaymentIntent> {
  const body = new URLSearchParams();
  if (input?.payment_method !== undefined) body.set("payment_method", input.payment_method);
  if (input?.return_url !== undefined) body.set("return_url", input.return_url);
  return stripePost<StripePaymentIntent>(
    `/v1/payment_intents/${encodeURIComponent(id)}/confirm`,
    body,
    opts,
    idempotencyKey,
  );
}

/**
 * Poll for a terminal status. Backoff: 500ms, 1s, 2s, 2s, 2s... cap 60s wall.
 * Returns the final PI once `status` is one of the terminal states.
 */
export async function pollUntilTerminal(
  id: string,
  opts: StripeClientOptions & { maxWaitMs?: number },
): Promise<StripePaymentIntent> {
  const maxWait = opts.maxWaitMs ?? 60_000;
  const start = Date.now();
  let delay = 500;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const pi = await retrievePaymentIntent(id, opts);
    if (
      pi.status === "succeeded" ||
      pi.status === "canceled" ||
      pi.status === "requires_payment_method" /* failed */ ||
      pi.status === "requires_action" /* terminal for automation — caller decides */
    ) {
      return pi;
    }
    if (Date.now() - start >= maxWait) return pi; // return whatever state we have
    await new Promise<void>((r) => setTimeout(r, delay));
    delay = Math.min(2000, delay * 2);
  }
}

// ─── Refunds ─────────────────────────────────────────────────────────

export interface CreateRefundInput {
  payment_intent?: string;
  charge?: string;
  amount?: number; // omit for full refund
  reason?: "duplicate" | "fraudulent" | "requested_by_customer";
  metadata?: Record<string, string>;
}

export async function createRefund(
  input: CreateRefundInput,
  opts: StripeClientOptions,
  idempotencyKey?: string,
): Promise<StripeRefund> {
  if (input.payment_intent === undefined && input.charge === undefined) {
    throw new Error("createRefund requires either payment_intent or charge");
  }
  const body = new URLSearchParams();
  if (input.payment_intent !== undefined) body.set("payment_intent", input.payment_intent);
  if (input.charge !== undefined) body.set("charge", input.charge);
  if (input.amount !== undefined) body.set("amount", String(input.amount));
  if (input.reason !== undefined) body.set("reason", input.reason);
  for (const [k, v] of Object.entries(input.metadata ?? {})) {
    body.set(`metadata[${k}]`, v);
  }
  return stripePost<StripeRefund>("/v1/refunds", body, opts, idempotencyKey);
}

export async function retrieveRefund(id: string, opts: StripeClientOptions): Promise<StripeRefund> {
  return stripeGet<StripeRefund>(`/v1/refunds/${encodeURIComponent(id)}`, opts);
}

// ─── Convenience: idempotency key helpers ─────────────────────────────

/** Build a deterministic idempotency key for a refund of a given PaymentIntent. */
export function refundIdempotencyKey(paymentIntentId: string, attempt: number): string {
  return `verify-refund-${paymentIntentId}-${attempt}`;
}
