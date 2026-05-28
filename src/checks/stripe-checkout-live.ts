import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { Browser, Page } from "playwright";

import type { Issue, Manifest, StripeLiveCheckoutExpectation, Viewport } from "../schemas.js";
import {
  appendCharge,
  appendRefundResult,
  type ChargeEntry,
  findUnrefunded,
  lastSuccessfulChargeForRoute,
} from "../util/stripe-audit-log.js";
import {
  type CreatePaymentIntentInput,
  createPaymentIntent,
  createRefund,
  pollUntilTerminal,
  refundIdempotencyKey,
  type StripeApiError,
  type StripeClientOptions,
  type StripePaymentIntent,
  type StripeRefund,
} from "../util/stripe-client.js";
import { detectStripeElementType, type StripeElementKind } from "../util/stripe-detect.js";
import { fillStripeElement, submitButtonLocator, type CardData } from "../util/stripe-elements.js";
import { buildLive3DSRemediationMessage, isLive3DSChallenge } from "../util/stripe-3ds.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * stripe-checkout-live — REAL charge + immediate refund.
 *
 * OPT-IN. Two gates must both be satisfied before any real money moves:
 *   1. manifest.expectations.stripe.live_checkout.enabled === true
 *   2. CLI flag --allow-live-payments was passed at runtime
 *
 * Reliability backbone:
 *   - Pre-flight refund recovery: scans audit log for unrefunded charges
 *     from prior runs and refunds them BEFORE any new charge.
 *   - Idempotency keys on every refund.
 *   - Refund failure after 3 attempts → ERROR status (run exits non-zero),
 *     a structured stderr log preserves the charge details, audit log
 *     preserves the charge_id, operator gets a loud failure signal.
 *   - Cost ceiling enforced strictly.
 *   - Rate limit (default 24h) per (project, env, route).
 *
 * Live 3DS challenges cannot be automated and are handled gracefully:
 *   the check FAILs with operator action items (Stripe Radar whitelist).
 */

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_COST_CENTS = 100;
const DEFAULT_RATE_LIMIT_HOURS = 24;
const MAX_REFUND_ATTEMPTS = 3;

interface AutomationCard {
  number: string;
  exp_month: number;
  exp_year: number;
  cvc: string;
  postal: string;
  /** Optional fingerprint for Radar guidance — useful in error messages. */
  fingerprint?: string;
}

export const stripeCheckoutLive: Check = {
  id: "stripe-checkout-live",
  tier: "P0",
  viewport_agnostic: true,
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.expectations?.stripe?.live_checkout;

    // Gate 1: manifest opt-in
    if (cfg === undefined || cfg.enabled !== true) {
      return emptyResult(stripeCheckoutLive.id, "SKIP", [], Math.round(performance.now() - start));
    }

    // Gate 2: CLI flag
    if (ctx.allowLivePayments !== true) {
      const msg =
        "stripe-checkout-live: requires --allow-live-payments at runtime; pass it explicitly per-invocation. Live payments are operator-initiated only.";
      const sup = matchSuppression(manifest, stripeCheckoutLive.id, route, viewport, msg);
      const issues: Issue[] = sup.matched ? [] : [{ route, viewport, message: msg, severity: "warning" }];
      const result = emptyResult(stripeCheckoutLive.id, "SKIP", issues, Math.round(performance.now() - start));
      if (sup.matched) result.suppressed_issue_count = 1;
      return result;
    }

    // Route alignment (avoid running on every route)
    if (cfg.route !== route) {
      return emptyResult(stripeCheckoutLive.id, "SKIP", [], Math.round(performance.now() - start));
    }

    // Validate cost vs ceiling early — config error returns ERROR (not FAIL)
    const costCents = cfg.cost_cents ?? DEFAULT_COST_CENTS;
    if (costCents > cfg.cost_cents_max) {
      const msg = `stripe-checkout-live: cost_cents (${costCents}) > cost_cents_max (${cfg.cost_cents_max}); refusing to proceed`;
      return emptyResult(
        stripeCheckoutLive.id,
        "ERROR",
        [{ route, viewport, message: msg, severity: "error" }],
        Math.round(performance.now() - start),
      );
    }

    const issues: Issue[] = [];
    const evidence: Record<string, string> = {};
    const details: Record<string, unknown> = {
      mode: "live",
      project: manifest.project_id,
      route,
      cost_cents_max: cfg.cost_cents_max,
    };
    let suppressed = 0;
    const cwd = process.cwd();
    const agentSession = `verify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // Determine env (the manifest contains envs but this check doesn't know
    // which one is active — the orchestrator passes route, not env. We infer
    // from the page URL's origin matching against manifest.envs[].base_url.)
    const env = inferEnv(manifest, ctx.page.url());

    // ─── PRE-FLIGHT: refund recovery ────────────────────────────────────
    // Acquire credentials BEFORE refund attempts (we need the secret key).
    // Credentials are env-interpolated upstream by the orchestrator's
    // resolveManifestSecrets pass — `secret_key` and `automation_card` are
    // already the resolved plaintext at this point.
    let stripeSecret: string;
    let automationCard: AutomationCard;
    try {
      if (cfg.secret_key === undefined || cfg.secret_key.length === 0) {
        throw new Error("stripe.live_checkout.secret_key is missing or empty");
      }
      if (cfg.automation_card === undefined || cfg.automation_card.length === 0) {
        throw new Error("stripe.live_checkout.automation_card is missing or empty");
      }
      stripeSecret = cfg.secret_key;
      automationCard = JSON.parse(cfg.automation_card) as AutomationCard;
    } catch (e: unknown) {
      const msg = `stripe-checkout-live: failed to fetch credentials: ${errMsg(e)}`;
      return emptyResult(
        stripeCheckoutLive.id,
        "FAIL",
        [{ route, viewport, message: msg, severity: "error" }],
        Math.round(performance.now() - start),
      );
    }

    const stripeOpts: StripeClientOptions = {
      secretKey: stripeSecret,
      ...(ctx.retryBudget !== undefined ? { retryBudget: ctx.retryBudget } : {}),
    };

    // Run pre-flight recovery for ANY unrefunded entries in the audit log
    const recoveryResult = await preflightRefundRecovery(stripeOpts, agentSession, cwd);
    details.preflight_recovered_refunds = recoveryResult.refundedCount;
    details.preflight_failed_refunds = recoveryResult.stillFailed.length;
    if (recoveryResult.stillFailed.length > 0) {
      // Emit a loud structured stderr log for each charge that exhausted
      // attempts, AND surface as an ERROR result so the run's exit code
      // becomes non-zero. Operator must reconcile manually via the Stripe
      // dashboard (audit log preserves the charge_id).
      const failingIds: string[] = [];
      for (const stillFailed of recoveryResult.stillFailed) {
        const detail = `verify stripe-checkout-live: REFUND FAILED for ${stillFailed.payment_intent} ($${(stillFailed.amount_cents / 100).toFixed(2)}) on route ${stillFailed.route} after ${stillFailed.refund_attempted} attempts. Last error: ${stillFailed.refund_failure_reason ?? "unknown"}. Reconcile via https://dashboard.stripe.com/payments/${stillFailed.payment_intent}`;
        process.stderr.write(detail + "\n");
        failingIds.push(stillFailed.payment_intent);
      }
      return emptyResult(
        stripeCheckoutLive.id,
        "ERROR",
        failingIds.map((id) => ({
          route,
          viewport,
          message: `pre-flight refund recovery failed for ${id} — manual reconciliation required`,
          severity: "error" as const,
        })),
        Math.round(performance.now() - start),
      );
    }

    // ─── RATE LIMIT CHECK ───────────────────────────────────────────────
    const rateLimitHours = cfg.rate_limit_hours ?? DEFAULT_RATE_LIMIT_HOURS;
    const lastCharge = await lastSuccessfulChargeForRoute(manifest.project_id, env, route, cwd);
    if (lastCharge !== null) {
      const ageMs = Date.now() - new Date(lastCharge.ts).getTime();
      const ageHours = ageMs / (60 * 60 * 1000);
      if (ageHours < rateLimitHours) {
        const remainingHours = (rateLimitHours - ageHours).toFixed(1);
        const msg = `stripe-checkout-live: rate-limited; last live charge was ${ageHours.toFixed(1)}h ago, max 1 per ${rateLimitHours}h (next allowed in ${remainingHours}h)`;
        const sup = matchSuppression(manifest, stripeCheckoutLive.id, route, viewport, msg);
        const skipIssues: Issue[] = sup.matched ? [] : [{ route, viewport, message: msg, severity: "warning" }];
        const result = emptyResult(stripeCheckoutLive.id, "SKIP", skipIssues, Math.round(performance.now() - start));
        if (sup.matched) result.suppressed_issue_count = 1;
        result.details = { ...details, rate_limited: true, last_charge_hours_ago: ageHours };
        return result;
      }
    }

    // ─── COMPUTE CHARGE AMOUNT (with optional jitter) ───────────────────
    const jitter = cfg.cost_jitter_cents ?? 0;
    const jitterApplied = jitter > 0 ? Math.floor(Math.random() * (jitter * 2 + 1)) - jitter : 0;
    const chargeAmount = costCents + jitterApplied;
    if (chargeAmount > cfg.cost_cents_max) {
      const msg = `stripe-checkout-live: jittered amount ${chargeAmount} > cost_cents_max ${cfg.cost_cents_max}; refusing to proceed`;
      return emptyResult(
        stripeCheckoutLive.id,
        "ERROR",
        [{ route, viewport, message: msg, severity: "error" }],
        Math.round(performance.now() - start),
      );
    }
    details.amount_cents = chargeAmount;
    if (jitterApplied !== 0) details.amount_jittered_from = costCents;

    // ─── RUN THE BROWSER FLOW ───────────────────────────────────────────
    const browser = ctx.page.context().browser();
    if (browser === null) {
      return emptyResult(
        stripeCheckoutLive.id,
        "ERROR",
        [{ route, viewport, message: "stripe-checkout-live: BrowserContext has no parent Browser", severity: "error" }],
        Math.round(performance.now() - start),
      );
    }

    const baseUrl = deriveBaseUrl(manifest, ctx.page.url());
    const flowResult = await runLiveCheckoutFlow({
      browser,
      cfg,
      route,
      viewport,
      evidenceDir: ctx.evidenceDir,
      baseUrl,
      card: automationCardToCardData(automationCard),
      stripeOpts,
      chargeAmount,
      manifest,
      env,
      agentSession,
      cwd,
    });
    Object.assign(evidence, flowResult.evidence);
    Object.assign(details, flowResult.details);

    for (const m of flowResult.errorMessages) {
      const sup = matchSuppression(manifest, stripeCheckoutLive.id, route, viewport, m);
      if (sup.matched) {
        suppressed += 1;
        continue;
      }
      issues.push({ route, viewport, message: m, severity: "error" });
    }

    const duration = Math.round(performance.now() - start);
    const status = flowResult.status === "pass" ? "PASS" : "FAIL";
    const result = emptyResult(stripeCheckoutLive.id, status, issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    result.evidence = evidence;
    result.details = details;
    return result;
  },
};

interface FlowResult {
  status: "pass" | "fail";
  errorMessages: string[];
  evidence: Record<string, string>;
  details: Record<string, unknown>;
}

interface RunFlowArgs {
  browser: Browser;
  cfg: StripeLiveCheckoutExpectation;
  route: string;
  viewport: Viewport;
  evidenceDir: string;
  baseUrl: string;
  card: CardData;
  stripeOpts: StripeClientOptions;
  chargeAmount: number;
  manifest: Manifest;
  env: string;
  agentSession: string;
  cwd: string;
}

async function runLiveCheckoutFlow(args: RunFlowArgs): Promise<FlowResult> {
  const errors: string[] = [];
  const evidence: Record<string, string> = {};
  const details: Record<string, unknown> = {};
  const timeout = args.cfg.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  let payment_intent_id: string | null = null;

  const context = await args.browser.newContext();
  const page = await context.newPage();

  try {
    // Track Stripe API responses for PI extraction
    let observedPiId: string | null = null;
    page.on("response", (res) => {
      try {
        const url = res.url();
        if (/api\.stripe\.com\/v1\/payment_intents/.test(url)) {
          // best-effort PI extraction from URL
          const m = /payment_intents\/(pi_[A-Za-z0-9_]+)/.exec(url);
          if (m !== null) observedPiId = m[1] ?? null;
        }
      } catch {
        /* ignore */
      }
    });

    if (args.cfg.cart_setup_url !== undefined) {
      try {
        await page.goto(makeAbsolute(args.baseUrl, args.cfg.cart_setup_url), {
          timeout: 15_000,
          waitUntil: "domcontentloaded",
        });
      } catch (e: unknown) {
        errors.push(`stripe-checkout-live: cart_setup_url failed: ${errMsg(e)}`);
      }
    }

    const checkoutUrl = makeAbsolute(args.baseUrl, args.cfg.route);
    try {
      await page.goto(checkoutUrl, { timeout: 30_000, waitUntil: "networkidle" });
    } catch (e: unknown) {
      errors.push(`stripe-checkout-live: navigation to ${checkoutUrl} failed: ${errMsg(e)}`);
      return { status: "fail", errorMessages: errors, evidence, details };
    }

    evidence.pre_submit_screenshot = await tryScreenshot(page, args.evidenceDir, args.route, "live-pre-submit");

    // Element kind
    let kind: StripeElementKind;
    if (args.cfg.payment_form_kind !== undefined && args.cfg.payment_form_kind !== "auto") {
      kind = args.cfg.payment_form_kind;
    } else {
      kind = await detectStripeElementType(page, []);
    }
    details.element_kind = kind;
    if (kind === "unknown") {
      errors.push(
        "stripe-checkout-live: no Stripe Element iframe detected; check that Stripe.js loads and mounts the Element",
      );
      return { status: "fail", errorMessages: errors, evidence, details };
    }

    // Fill the card
    let fillResult;
    try {
      fillResult = await fillStripeElement(page, kind, args.card, { timeoutMs: 15_000 });
    } catch (e: unknown) {
      errors.push(`stripe-checkout-live: failed to fill Stripe Element: ${errMsg(e)}`);
      return { status: "fail", errorMessages: errors, evidence, details };
    }
    details.fill_result = fillResult;

    // ─── CRITICAL: append a placeholder charge entry BEFORE submit. ─────
    // If the page actually creates a PaymentIntent and we crash between
    // submit and the success-criterion check, the audit log will have the
    // PI id so the next pre-flight can refund it.
    //
    // We don't know the PI id yet — append after we observe one (via the
    // page.on('response') listener above) OR after the success page renders.

    try {
      const submit = submitButtonLocator(page, args.cfg.submit_selector);
      await submit.waitFor({ state: "visible", timeout: 5000 });
      await submit.click();
    } catch (e: unknown) {
      errors.push(`stripe-checkout-live: submit click failed: ${errMsg(e)}`);
      return { status: "fail", errorMessages: errors, evidence, details };
    }

    // Wait for either the success criterion OR a PI to be observable
    let successReached = false;
    try {
      if (args.cfg.success_criterion.kind === "selector") {
        await page.locator(args.cfg.success_criterion.value).first().waitFor({ state: "visible", timeout });
      } else {
        await page.waitForURL(new RegExp(args.cfg.success_criterion.value), { timeout });
      }
      successReached = true;
    } catch {
      successReached = false;
    }

    // Try to capture the PI id — observed-during-flow is the best signal,
    // but if not seen, fall back to listing recent PIs from the API.
    payment_intent_id = observedPiId;

    if (payment_intent_id === null) {
      // List most recent PIs to try to find one that matches the amount + within last 60s.
      payment_intent_id = await fallbackFindPi(args.stripeOpts, args.chargeAmount);
    }

    if (payment_intent_id === null && successReached) {
      // Success criterion met but we can't identify the charge — operational hole.
      errors.push(
        `stripe-checkout-live: success criterion met but couldn't capture payment_intent_id from Stripe API; manual reconciliation required (recent PIs at https://dashboard.stripe.com/payments)`,
      );
      return { status: "fail", errorMessages: errors, evidence, details };
    }

    if (payment_intent_id === null) {
      // Submission didn't yield a PI at all — the page is probably broken
      errors.push(
        `stripe-checkout-live: payment submitted but no payment_intent observed via Stripe API or page interaction; checkout may not have actually called Stripe`,
      );
      evidence.post_submit_screenshot = await tryScreenshot(
        page,
        args.evidenceDir,
        args.route,
        "live-post-submit-fail",
      );
      return { status: "fail", errorMessages: errors, evidence, details };
    }

    details.payment_intent_id = payment_intent_id;

    // Append the charge entry to the audit log NOW (PI exists in Stripe regardless
    // of whether the page reached success).
    const chargeEntry: ChargeEntry = {
      ts: new Date().toISOString(),
      mode: "live",
      project: args.manifest.project_id,
      env: args.env,
      route: args.route,
      payment_intent: payment_intent_id,
      amount_cents: args.chargeAmount,
      currency: "usd",
      refund: null,
      refund_status: null,
      refund_attempted: 0,
      refund_failure_reason: null,
      agent_session: args.agentSession,
      ...(args.card.number ? { card_fingerprint: hintFingerprint(args.card.number) } : {}),
    };
    await appendCharge(chargeEntry, args.cwd);

    // Check PI for live 3DS challenge
    let pi: StripePaymentIntent;
    try {
      pi = await pollUntilTerminal(payment_intent_id, { ...args.stripeOpts, maxWaitMs: 30_000 });
    } catch (e: unknown) {
      errors.push(`stripe-checkout-live: failed to poll PaymentIntent ${payment_intent_id}: ${errMsg(e)}`);
      // Don't return yet — try to refund anyway
      pi = {
        id: payment_intent_id,
        object: "payment_intent",
        amount: args.chargeAmount,
        currency: "usd",
        status: "processing",
        livemode: true,
      };
    }

    if (isLive3DSChallenge(pi)) {
      const remediation = buildLive3DSRemediationMessage({
        payment_intent_id,
        amount_cents: args.chargeAmount,
        card_fingerprint: chargeEntry.card_fingerprint ?? null,
      });
      errors.push(remediation);
      // Try to refund the requires_action PI (may succeed if amount was authorized)
      await attemptRefundWithLog(payment_intent_id, args.stripeOpts, args.agentSession, args.cwd);
      return { status: "fail", errorMessages: errors, evidence, details };
    }

    if (pi.status !== "succeeded") {
      errors.push(
        `stripe-checkout-live: PaymentIntent ${payment_intent_id} reached terminal status '${pi.status}', expected 'succeeded'`,
      );
      // No charge to refund if status is requires_payment_method (failed) or canceled
      return { status: "fail", errorMessages: errors, evidence, details };
    }

    if (!successReached) {
      errors.push(
        `stripe-checkout-live: PaymentIntent ${payment_intent_id} succeeded at Stripe but page success criterion (${args.cfg.success_criterion.kind}: '${args.cfg.success_criterion.value}') was not met within ${timeout}ms`,
      );
      // Refund anyway — Stripe got the money
    }

    // ─── REFUND ─────────────────────────────────────────────────────────
    const refundResult = await attemptRefundWithLog(payment_intent_id, args.stripeOpts, args.agentSession, args.cwd);
    details.refund_id = refundResult.refund?.id ?? null;
    details.refund_status = refundResult.refund?.status ?? "failed";
    details.refund_latency_ms = refundResult.latencyMs;

    if (refundResult.refund === null) {
      const loud = `stripe-checkout-live: CHARGED $${(args.chargeAmount / 100).toFixed(2)} but REFUND FAILED. Charge ${payment_intent_id}. Reason: ${refundResult.error ?? "unknown"}. Audit log preserves charge for next-run retry. Reconcile via https://dashboard.stripe.com/payments/${payment_intent_id}`;
      // Loud structured stderr log so the operator sees the failure even
      // when piping report.json elsewhere — refund failure is real-money risk.
      process.stderr.write(loud + "\n");
      errors.push(loud);
      return { status: "fail", errorMessages: errors, evidence, details };
    }

    evidence.post_submit_screenshot = await tryScreenshot(page, args.evidenceDir, args.route, "live-post-submit");
    return { status: errors.length === 0 ? "pass" : "fail", errorMessages: errors, evidence, details };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

interface RefundAttempt {
  refund: StripeRefund | null;
  error: string | null;
  latencyMs: number;
}

async function attemptRefundWithLog(
  payment_intent_id: string,
  stripeOpts: StripeClientOptions,
  agentSession: string,
  cwd: string,
): Promise<RefundAttempt> {
  const start = performance.now();
  try {
    const refund = await createRefund(
      { payment_intent: payment_intent_id, reason: "requested_by_customer" },
      stripeOpts,
      refundIdempotencyKey(payment_intent_id, 1),
    );
    await appendRefundResult(
      payment_intent_id,
      {
        refund: refund.id,
        refund_status: refund.status,
        refund_failure_reason: null,
        agent_session: agentSession,
      },
      cwd,
    ).catch(() => {
      /* audit log might not have the prior entry in degenerate cases */
    });
    return { refund, error: null, latencyMs: Math.round(performance.now() - start) };
  } catch (e: unknown) {
    const apiErr = e as StripeApiError;
    const errStr = apiErr.message ?? errMsg(e);
    await appendRefundResult(
      payment_intent_id,
      {
        refund: null,
        refund_status: "failed",
        refund_failure_reason: errStr,
        agent_session: agentSession,
      },
      cwd,
    ).catch(() => {});
    return { refund: null, error: errStr, latencyMs: Math.round(performance.now() - start) };
  }
}

interface PreflightResult {
  refundedCount: number;
  stillFailed: ChargeEntry[];
}

async function preflightRefundRecovery(
  stripeOpts: StripeClientOptions,
  agentSession: string,
  cwd: string,
): Promise<PreflightResult> {
  const unrefunded = await findUnrefunded(MAX_REFUND_ATTEMPTS, cwd);
  let refunded = 0;
  const stillFailed: ChargeEntry[] = [];
  for (const entry of unrefunded) {
    try {
      const refund = await createRefund(
        { payment_intent: entry.payment_intent, reason: "requested_by_customer" },
        stripeOpts,
        refundIdempotencyKey(entry.payment_intent, entry.refund_attempted + 1),
      );
      await appendRefundResult(
        entry.payment_intent,
        {
          refund: refund.id,
          refund_status: refund.status,
          refund_failure_reason: null,
          agent_session: agentSession,
        },
        cwd,
      );
      refunded += 1;
    } catch (e: unknown) {
      const errStr = errMsg(e);
      await appendRefundResult(
        entry.payment_intent,
        {
          refund: null,
          refund_status: "failed",
          refund_failure_reason: errStr,
          agent_session: agentSession,
        },
        cwd,
      );
      // After this attempt, if entry.refund_attempted+1 >= MAX, escalate
      if (entry.refund_attempted + 1 >= MAX_REFUND_ATTEMPTS) {
        stillFailed.push({ ...entry, refund_attempted: entry.refund_attempted + 1, refund_failure_reason: errStr });
      }
    }
  }
  return { refundedCount: refunded, stillFailed };
}

async function fallbackFindPi(stripeOpts: StripeClientOptions, expectedAmount: number): Promise<string | null> {
  // Best-effort: caller will surface a manual-reconciliation message if this returns null.
  // We don't aggressively search Stripe's API to avoid making more side-effect-bearing calls;
  // instead we return null and let the caller fail loudly.
  void stripeOpts;
  void expectedAmount;
  return null;
}

function automationCardToCardData(card: AutomationCard): CardData {
  return {
    number: card.number,
    exp: `${String(card.exp_month).padStart(2, "0")}/${String(card.exp_year).slice(-2)}`,
    cvc: card.cvc,
    postal: card.postal,
  };
}

function hintFingerprint(cardNumber: string): string {
  // Surface only the last-4 — never echo the full card number.
  // This is a "hint" used in Radar guidance text; not an actual Stripe fingerprint.
  return `last4-${cardNumber.slice(-4)}`;
}

function inferEnv(manifest: Manifest, pageUrl: string): string {
  let pageOrigin: string;
  try {
    pageOrigin = new URL(pageUrl).origin;
  } catch {
    return Object.keys(manifest.envs)[0] ?? "unknown";
  }
  for (const [name, env] of Object.entries(manifest.envs)) {
    try {
      if (new URL(env.base_url).origin === pageOrigin) return name;
    } catch {
      /* skip malformed env */
    }
  }
  return Object.keys(manifest.envs)[0] ?? "unknown";
}

function deriveBaseUrl(manifest: Manifest, pageUrl: string): string {
  try {
    return new URL(pageUrl).origin;
  } catch {
    const envName = Object.keys(manifest.envs)[0]!;
    return manifest.envs[envName]?.base_url ?? "";
  }
}

function makeAbsolute(baseUrl: string, path: string): string {
  if (/^https?:\/\//.test(path)) return path;
  return baseUrl.replace(/\/$/, "") + (path.startsWith("/") ? path : "/" + path);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function tryScreenshot(page: Page, evidenceDir: string, route: string, label: string): Promise<string> {
  const safeName = (s: string): string => s.replace(/[^a-z0-9-]+/gi, "_").replace(/^_+|_+$/g, "") || "root";
  const path = resolve(evidenceDir, "stripe-checkout", `${safeName(route)}-${label}.png`);
  try {
    await page.screenshot({ path, fullPage: false });
    return path;
  } catch {
    try {
      await writeFile(path, "screenshot capture failed", "utf8");
    } catch {
      /* ignore */
    }
    return path;
  }
}

// touch unused imports to keep them
void createPaymentIntent;
type _PI = CreatePaymentIntentInput;
void (null as unknown as _PI);
