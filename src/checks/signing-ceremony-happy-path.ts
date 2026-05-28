// v0.15.0 — signing-ceremony-happy-path check.
//
// End-to-end e-sign ceremony drive. Allocates a stub ceremony via the eleet-
// esign Producer API (IAM sigv4), opens the signer URL in Playwright, drives
// the UI through to "signed", and asserts BOTH:
//   1. The success step renders (success_selector visible).
//   2. The network ordering invariant: POST /v1/public/signer/{token}/fields
//      MUST precede POST /v1/public/signer/{token}/sign.
//
// The second assertion catches the eleet-esign 2026-04-24 incident: the
// Sign step's onSign() called POST /sign without first calling POST /fields
// to save the SIGNATURE field value. Backend rejected with 400 "structural
// violation: required field '...' is not yet saved for this signer". Existing
// browser checks miss this entire class — they only know "page loaded" and
// "didn't crash". This check knows "the network sequence the API contract
// demands."
//
// Lifecycle (every run, regardless of outcome):
//   create → drive → ASSERT → cancel-in-finally
//
// Cleanup discipline: POST /v1/ceremonies/{id}/cancel runs in finally{}
// so the ceremonies table doesn't leak half-completed entries even if the
// drive throws or the success_selector times out.

import type { BrowserContext, Page, Request as PwRequest } from "playwright";

import type { Issue, SigningCeremonyHappyPathExpectation } from "../schemas.js";
import {
  EsignApiError,
  EsignProducerClient,
  type CreateCeremonyInput,
  type CreatedCeremony,
  type EsignProducerClientOptions,
} from "../util/esign-producer-client.js";
import type { Check, CheckContext } from "./types.js";
import { emptyResult } from "./types.js";

type RootCause =
  | "web_layer_missing_savefields_call_before_commitsignature"
  | "skeleton_loading_ui_not_hidden_after_hydration"
  | "sign_endpoint_returned_unexpected_status"
  | "success_selector_timeout"
  | "producer_api_unreachable"
  | "playwright_navigation_failed"
  | "ceremony_cleanup_failed";

interface ObservedSignal {
  ceremony_id?: string;
  sign_url?: string;
  fields_request_observed?: boolean;
  sign_request_observed?: boolean;
  fields_status?: number;
  sign_status?: number;
  sign_response_body_excerpt?: string;
  loading_text_still_visible_after_ms?: number;
  classification?: RootCause;
  error?: string;
}

const DEFAULT_SUCCESS_SELECTOR = "[data-testid='ceremony-success']";
const DEFAULT_LEGAL_NAME = "Verify Runner Smoke Test";
const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_PURPOSE = "verify-smoke";
const DEFAULT_SIGNER_EMAIL = "verify-runner@verify.eleet.ai";
const SKELETON_TEXT_PATTERN = /Loading your signing ceremony|Loading\.\.\.|Loading…/i;

// Test injection: bypass the network for unit tests by injecting a mock
// EsignProducerClient + Page. Production runs always use the real client.
export interface SigningCeremonyTestHooks {
  /** Override the EsignProducerClient instance. */
  producerClient?: EsignProducerClient;
  /** Override the Page used to drive the ceremony. */
  page?: Page;
}

let testHooks: SigningCeremonyTestHooks = {};
/** Test-only: install hooks that override the producer client + page. */
export function __setTestHooks(hooks: SigningCeremonyTestHooks): void {
  testHooks = hooks;
}
/** Test-only: clear the test hooks. */
export function __clearTestHooks(): void {
  testHooks = {};
}

export const signingCeremonyHappyPath: Check = {
  id: "signing-ceremony-happy-path",
  tier: "P0", // revenue-blocking: a broken signing ceremony = customers cannot complete contracts
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.expectations?.signing_ceremony_happy_path;
    if (cfg === undefined || cfg.enabled !== true) {
      return emptyResult(signingCeremonyHappyPath.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const successSelector = cfg.success_selector ?? DEFAULT_SUCCESS_SELECTOR;
    const legalName = cfg.signer_legal_name ?? DEFAULT_LEGAL_NAME;
    const totalTimeoutMs = cfg.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    const purpose = cfg.purpose ?? DEFAULT_PURPOSE;

    const issues: Issue[] = [];
    const sig: ObservedSignal = {};

    // Producer client — real or test-injected.
    const producer =
      testHooks.producerClient ??
      new EsignProducerClient({
        baseUrl: cfg.api_base_url,
        ...(cfg.region !== undefined ? { region: cfg.region } : {}),
        timeoutMs: Math.min(30_000, Math.floor(totalTimeoutMs / 3)),
      } satisfies EsignProducerClientOptions);

    // Step 1: allocate ceremony.
    let created: CreatedCeremony;
    try {
      created = await producer.createCeremony(buildCeremonyInput(cfg, purpose));
    } catch (e: unknown) {
      sig.classification = "producer_api_unreachable";
      sig.error = e instanceof Error ? e.message : String(e);
      issues.push({
        route,
        viewport,
        message: `signing-ceremony: Producer API createCeremony failed — ${sig.error}`,
        severity: "error",
      });
      const result = emptyResult(signingCeremonyHappyPath.id, "FAIL", issues, Math.round(performance.now() - start));
      result.details = stampDetails(sig);
      return result;
    }
    sig.ceremony_id = created.ceremonyId;
    const signUrl = created.signers[0]?.signUrl;
    if (signUrl === undefined) {
      sig.classification = "producer_api_unreachable";
      sig.error = "createCeremony returned no signers[0].signUrl";
      await safelyCancel(producer, created.ceremonyId, sig, ctx);
      issues.push({
        route,
        viewport,
        message: `signing-ceremony: createCeremony response missing signUrl on signers[0]`,
        severity: "error",
      });
      const result = emptyResult(signingCeremonyHappyPath.id, "FAIL", issues, Math.round(performance.now() - start));
      result.details = stampDetails(sig);
      return result;
    }
    sig.sign_url = signUrl;

    // Step 2: drive the ceremony in a fresh BrowserContext (don't pollute the
    // route capture's context with ceremony cookies). Cleanup in finally.
    let driveError: { classification: RootCause; message: string } | null = null;
    let context: BrowserContext | null = null;
    let page: Page | null = null;
    try {
      if (testHooks.page !== undefined) {
        page = testHooks.page;
      } else {
        const browser = ctx.page.context().browser();
        if (browser === null) throw new Error("playwright browser not available on ctx.page");
        context = await browser.newContext({ ignoreHTTPSErrors: true });
        page = await context.newPage();
      }

      // Wire request listeners BEFORE navigation so we capture the entire flow.
      const fieldsRequests: { request: PwRequest; tsMs: number }[] = [];
      const signRequests: { request: PwRequest; tsMs: number }[] = [];
      const navStartMs = performance.now();
      page.on("request", (req) => {
        const u = req.url();
        const m = req.method();
        if (m !== "POST") return;
        if (/\/v1\/public\/signer\/[^/]+\/fields\b/.test(u)) {
          fieldsRequests.push({ request: req, tsMs: performance.now() - navStartMs });
        } else if (/\/v1\/public\/signer\/[^/]+\/sign\b/.test(u)) {
          signRequests.push({ request: req, tsMs: performance.now() - navStartMs });
        }
      });

      // Stash sign-response status + body for diagnosis.
      let signResponseStatus: number | undefined;
      let signResponseBody: string | undefined;
      page.on("response", (res) => {
        const u = res.url();
        if (!/\/v1\/public\/signer\/[^/]+\/sign\b/.test(u)) return;
        signResponseStatus = res.status();
        // Best-effort body capture; ignore parsing failures.
        res
          .text()
          .then((t) => {
            signResponseBody = t.slice(0, 500);
          })
          .catch(() => {});
      });

      ctx.markInteraction(); // signal: scripted interaction starts here

      // Drive the UI. Each click is best-effort; we tolerate selector misses
      // because the eleet-esign UI may evolve. The CONTRACT is "the ceremony
      // reaches the success step" — the path through is approximate.
      await page.goto(signUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });

      // Step a: dismiss skeleton / landing if present
      await tryClickFirst(page, [
        'button:has-text("Get started")',
        'button:has-text("Start")',
        '[data-testid="ceremony-start"]',
      ]);
      // Step b: consent checkbox
      await tryClickFirst(page, ['input[type="checkbox"]', '[data-testid="consent-checkbox"]']);
      // Step c: continue from disclosure
      await tryClickFirst(page, ['button:has-text("Continue")', '[data-testid="ceremony-continue"]']);
      // Step d: continue to sign
      await tryClickFirst(page, [
        'button:has-text("Continue to sign")',
        'button:has-text("Sign")',
        '[data-testid="ceremony-continue-to-sign"]',
      ]);
      // Step e: enter legal name
      await tryFillFirst(page, legalName, [
        'input[name="legalName"]',
        'input[name="legal_name"]',
        '[data-testid="signature-legal-name-input"]',
        'input[type="text"]',
      ]);
      // Step f: click Sign document
      await tryClickFirst(page, [
        'button:has-text("Sign document")',
        'button:has-text("Sign")',
        '[data-testid="commit-signature"]',
      ]);

      // Wait for either the success selector OR enough time has elapsed to
      // diagnose why it never appeared.
      const successWaitMs = Math.max(10_000, Math.floor(totalTimeoutMs / 2));
      try {
        await page.locator(successSelector).waitFor({ state: "visible", timeout: successWaitMs });
      } catch (e: unknown) {
        // success_selector didn't appear. Classify why.
        // Check if the skeleton/loading text is still visible — the
        // skeleton-stuck failure mode.
        const bodyText =
          (await page
            .locator("body")
            .innerText()
            .catch(() => "")) ?? "";
        if (SKELETON_TEXT_PATTERN.test(bodyText)) {
          driveError = {
            classification: "skeleton_loading_ui_not_hidden_after_hydration",
            message: "Loading skeleton still visible after timeout — UI never hydrated",
          };
          sig.loading_text_still_visible_after_ms = successWaitMs;
        } else if (signResponseStatus !== undefined && signResponseStatus >= 400) {
          // POST /sign returned a 4xx/5xx — discriminate the structural-violation case.
          sig.sign_status = signResponseStatus;
          if (signResponseBody !== undefined) sig.sign_response_body_excerpt = signResponseBody;
          if (
            signResponseStatus === 400 &&
            signResponseBody !== undefined &&
            /not yet saved for this signer|structural violation/i.test(signResponseBody)
          ) {
            driveError = {
              classification: "web_layer_missing_savefields_call_before_commitsignature",
              message: `POST /sign returned 400: ${signResponseBody.slice(0, 200)}`,
            };
          } else {
            driveError = {
              classification: "sign_endpoint_returned_unexpected_status",
              message: `POST /sign returned ${signResponseStatus}: ${(signResponseBody ?? "").slice(0, 200)}`,
            };
          }
        } else {
          driveError = {
            classification: "success_selector_timeout",
            message: `success_selector '${successSelector}' did not appear within ${successWaitMs}ms (post-flow url=${page.url()})`,
          };
        }
      }

      sig.fields_request_observed = fieldsRequests.length > 0;
      sig.sign_request_observed = signRequests.length > 0;
      if (sig.sign_status === undefined && signResponseStatus !== undefined) {
        sig.sign_status = signResponseStatus;
      }

      // Network-ordering invariant: POST /fields MUST PRECEDE POST /sign.
      // If sign was sent without a preceding fields, that's the eleet-esign
      // 2026-04-24 structural-violation class. Surface even on a soft success.
      if (signRequests.length > 0 && fieldsRequests.length === 0) {
        driveError ??= {
          classification: "web_layer_missing_savefields_call_before_commitsignature",
          message:
            "POST /sign was sent without a preceding POST /fields — structural-violation class (the eleet-esign 2026-04-24 incident)",
        };
      } else if (signRequests.length > 0 && fieldsRequests.length > 0) {
        const firstSignTs = signRequests[0]!.tsMs;
        const firstFieldsTs = fieldsRequests[0]!.tsMs;
        if (firstSignTs < firstFieldsTs) {
          driveError ??= {
            classification: "web_layer_missing_savefields_call_before_commitsignature",
            message: `POST /sign (t=${firstSignTs.toFixed(0)}ms) was sent BEFORE POST /fields (t=${firstFieldsTs.toFixed(0)}ms)`,
          };
        }
      }
    } catch (e: unknown) {
      driveError = {
        classification: "playwright_navigation_failed",
        message: e instanceof Error ? e.message.split("\n")[0]! : String(e),
      };
    } finally {
      // Cleanup the page first (closes capture listeners), then the context, then cancel ceremony.
      if (page !== null && testHooks.page === undefined) {
        await page.close().catch(() => {});
      }
      if (context !== null) {
        await context.close().catch(() => {});
      }
      // Cleanup is sacred — runs even on success, even on drive failure.
      await safelyCancel(producer, created.ceremonyId, sig, ctx);
    }

    if (driveError !== null) {
      sig.classification = driveError.classification;
      issues.push({
        route,
        viewport,
        message: `signing-ceremony: ${driveError.message}`,
        severity: "error",
      });
    }

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(signingCeremonyHappyPath.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    result.details = stampDetails(sig);
    return result;
  },
};

function buildCeremonyInput(cfg: SigningCeremonyHappyPathExpectation, purpose: string): CreateCeremonyInput {
  const signerEmail = DEFAULT_SIGNER_EMAIL;
  return {
    purpose,
    document: { s3Uri: cfg.document_s3_uri },
    signerRoles: [
      { id: "signer1", label: "Signer 1", order: 1, required: true },
      { id: "signer2", label: "Signer 2", order: 2, required: true },
    ],
    fields: [
      {
        id: "signer1_signature",
        kind: "SIGNATURE",
        role: "signer1",
        required: true,
        page: 1,
        x: 50,
        y: 130,
        width: 240,
        height: 60,
      },
      {
        id: "signer2_signature",
        kind: "SIGNATURE",
        role: "signer2",
        required: true,
        page: 2,
        x: 50,
        y: 130,
        width: 240,
        height: 60,
      },
    ],
    signers: [
      { role: "signer1", legalName: "Verify Signer One", email: signerEmail },
      { role: "signer2", legalName: "Verify Signer Two", email: signerEmail },
    ],
    expiresInHours: 1,
    metadata: { source: "verify@signing-ceremony-happy-path" },
  };
}

async function safelyCancel(
  producer: EsignProducerClient,
  ceremonyId: string,
  sig: ObservedSignal,
  ctx: CheckContext,
): Promise<void> {
  try {
    await producer.cancelCeremony(ceremonyId);
  } catch (e: unknown) {
    // Don't FAIL the check on cleanup failure — the underlying signing test
    // result is the truth. But surface as a logger.warn so operators see
    // table-leak risk in production.
    const msg = e instanceof EsignApiError ? `${e.message} (status=${e.status})` : (e as Error).message;
    ctx.logger.warn("signing-ceremony.cleanup_failed", { ceremony_id: ceremonyId, error: msg });
    if (sig.classification === undefined) {
      sig.classification = "ceremony_cleanup_failed";
    }
    sig.error = `cleanup failed: ${msg}`;
  }
}

async function tryClickFirst(page: Page, selectors: string[]): Promise<boolean> {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      await loc.click({ timeout: 2000 });
      return true;
    } catch {
      // try next
    }
  }
  return false;
}

async function tryFillFirst(page: Page, value: string, selectors: string[]): Promise<boolean> {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      await loc.fill(value, { timeout: 2000 });
      return true;
    } catch {
      // try next
    }
  }
  return false;
}

function stampDetails(sig: ObservedSignal): Record<string, unknown> {
  const out: Record<string, unknown> = { observed_signals: sig };
  if (sig.classification !== undefined) out["suspected_root_cause"] = sig.classification;
  return out;
}
