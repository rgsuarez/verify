// Pre-route auth bootstrap.
//
// When `manifest.auth.persist_session === true`, the orchestrator calls
// `bootstrapAuthState` ONCE before the per-route loop. The captured
// `StorageState` is then seeded into every BrowserContext created for route
// captures, so authenticated routes (anything in `protected_routes` or
// behind a redirect-to-login) actually reach their post-login state.
//
// Failure modes:
//   • Credential resolution error → return { error }; orchestrator surfaces
//     it as an auth-flow ERROR result and SKIPs all protected routes (no
//     point checking what we can't reach).
//   • Login form fill / success-selector timeout → same.
//   • Browser launch error → propagate (not auth-related).
//
// We never silently fall back to unauthenticated — that would mask a real
// auth failure with misleading PASSes on /login redirect targets.
//
// Credentials are sourced directly from `manifest.auth.email` and
// `manifest.auth.password` (env-interpolated upstream by the orchestrator's
// resolveManifestSecrets pass).

import type { Browser, BrowserContext, Page } from "playwright";

import type { AuthConfig, Manifest } from "../schemas.js";
import { fillLogin } from "./auth-form.js";

/**
 * StorageState as returned by Playwright's `BrowserContext.storageState()`.
 * Re-exported here for callers (orchestrator, ContextPool) that don't want
 * to depend on Playwright types directly.
 */
export type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

export type BootstrapResult =
  | { ok: true; state: StorageState; durationMs: number }
  | { ok: false; error: string; durationMs: number };

export interface BootstrapOpts {
  manifest: Manifest;
  /** Effective auth config (env-override merged on top of manifest.auth). */
  auth: AuthConfig;
  /** Origin to base the login URL against (env's base_url). */
  baseOrigin: string;
  /** Browser to open the bootstrap context on. */
  browser: Browser;
  /** Per-step timeout. Defaults conservative; matches auth-flow check. */
  timeoutMs?: number;
  /** Test injection: override the credentials sourced from the manifest. */
  credentialsOverride?: { email: string; password: string };
  /** Test injection: provide a Page (skips browser.newContext()). */
  pageOverride?: Page;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export async function bootstrapAuthState(opts: BootstrapOpts): Promise<BootstrapResult> {
  const start = performance.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let credentials: { email: string; password: string };
  try {
    credentials = opts.credentialsOverride ?? readCredentials(opts.auth);
  } catch (e: unknown) {
    return failure(start, `credential fetch failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  let context: BrowserContext | null = null;
  let page: Page;
  try {
    if (opts.pageOverride !== undefined) {
      page = opts.pageOverride;
      context = page.context();
    } else {
      context = await opts.browser.newContext({ ignoreHTTPSErrors: true });
      page = await context.newPage();
    }

    const loginUrl = new URL(opts.auth.login_url, opts.baseOrigin).toString();
    try {
      await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
      await fillLogin(page, credentials);
      // Best-effort: wait until the URL no longer contains login_url. Some
      // success states navigate, some replace history, some only swap the DOM.
      await page.waitForURL((u) => !u.toString().includes(opts.auth.login_url), { timeout: timeoutMs }).catch(() => {});
      await page.locator(opts.auth.success_selector).waitFor({ state: "visible", timeout: timeoutMs });
    } catch (e: unknown) {
      const urlAfter = page.url();
      const titleAfter = await page.title().catch(() => "");
      const message = e instanceof Error ? e.message.split("\n")[0] : String(e);
      return failure(start, `auth bootstrap failed: ${message} (post-login url=${urlAfter}, title="${titleAfter}")`);
    }

    const state = await context.storageState();
    return { ok: true, state, durationMs: Math.round(performance.now() - start) };
  } finally {
    if (opts.pageOverride === undefined && context !== null) {
      await context.close().catch(() => {});
    }
  }
}

function failure(start: number, error: string): BootstrapResult {
  return { ok: false, error, durationMs: Math.round(performance.now() - start) };
}

function readCredentials(auth: AuthConfig): { email: string; password: string } {
  if (auth.email === undefined || auth.email.length === 0) {
    throw new Error("auth.email is missing or empty (was the ${ENV_VAR} interpolation resolved?)");
  }
  if (auth.password === undefined || auth.password.length === 0) {
    throw new Error("auth.password is missing or empty (was the ${ENV_VAR} interpolation resolved?)");
  }
  return { email: auth.email, password: auth.password };
}
