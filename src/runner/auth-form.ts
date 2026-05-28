// v0.14.0 — shared form-fill primitives for auth flows.
//
// Both the auth-flow check (post-route verification) AND the orchestrator's
// pre-route auth bootstrap (when manifest.auth.persist_session: true) call
// fillLogin against a Playwright Page. Keeping the selector list and
// fill/submit choreography in one place means:
//   • Adding support for a new login UI is a single-file change.
//   • The auth-flow check and the bootstrap path can never diverge in their
//     interpretation of "what counts as a login form".
//
// This module is intentionally selector-list-driven, not framework-aware.
// Cognito (hosted UI), custom React/Vue forms, and plain HTML <form>s all
// look the same from Playwright's perspective.

import type { Page } from "playwright";

const EMAIL_SELECTORS = [
  'input[name="username"]',
  'input[type="email"]',
  'input[name="email"]',
  "input#signInFormUsername",
  'input[autocomplete="email"]',
  'input[autocomplete="username"]',
];

const PASSWORD_SELECTORS = [
  'input[type="password"]',
  "input#signInFormPassword",
  'input[autocomplete="current-password"]',
];

const SUBMIT_SELECTORS = [
  'button[type="submit"]',
  'input[type="submit"]',
  'button:has-text("Sign in")',
  'button:has-text("Log in")',
  'button:has-text("Continue")',
  'a.btn:has-text("Sign in")',
];

async function tryOne(
  page: Page,
  selectors: string[],
  action: "fill" | "click",
  value?: string,
): Promise<string | null> {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (action === "fill") {
        await loc.fill(value ?? "", { timeout: 3000 });
      } else {
        await loc.click({ timeout: 3000 });
      }
      return sel;
    } catch {
      // selector didn't match — try next
    }
  }
  return null;
}

/**
 * Fills email + password and clicks submit. Throws on first selector class
 * that fully exhausts. The caller is responsible for navigating to the login
 * page first AND waiting for the success_selector after this returns.
 */
export async function fillLogin(page: Page, creds: { email: string; password: string }): Promise<void> {
  const emailSel = await tryOne(page, EMAIL_SELECTORS, "fill", creds.email);
  if (emailSel === null) throw new Error("login form: no email/username input matched");
  const passSel = await tryOne(page, PASSWORD_SELECTORS, "fill", creds.password);
  if (passSel === null) throw new Error("login form: no password input matched");
  const submit = await tryOne(page, SUBMIT_SELECTORS, "click");
  if (submit === null) throw new Error("login form: no submit button matched");
}
