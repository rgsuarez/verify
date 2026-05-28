import type { AuthConfig, Issue } from "../schemas.js";
import { fillLogin } from "../runner/auth-form.js";
import type { Check } from "./types.js";
import { emptyResult } from "./types.js";

export const authFlow: Check = {
  id: "auth-flow",
  tier: "P0",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const auth = manifest.auth;
    if (auth === undefined) {
      return emptyResult(authFlow.id, "SKIP", [], Math.round(performance.now() - start));
    }
    if (!routeRequiresAuth(auth, route)) {
      return emptyResult(authFlow.id, "SKIP", [], Math.round(performance.now() - start));
    }
    if (auth.persist_session === true) {
      // Bootstrap path took ownership of login pre-route. Nothing to verify here.
      const result = emptyResult(authFlow.id, "SKIP", [], Math.round(performance.now() - start));
      result.details = { skipped_reason: "session bootstrapped pre-route by orchestrator (persist_session=true)" };
      return result;
    }

    const issues: Issue[] = [];
    let credentials: { email: string; password: string } | null = null;
    try {
      credentials = readCredentials(auth);
    } catch (e: unknown) {
      issues.push({
        route,
        viewport,
        message: `credential fetch failed: ${e instanceof Error ? e.message : String(e)}`,
        severity: "error",
      });
    }

    if (credentials !== null) {
      // Run the auth flow on a brand-new page in a fresh browser context so we
      // are not influenced by cookies, pending navigations, or event listeners
      // from the route-level captureRoute that preceded us. Some auth systems
      // bind anti-bot state on the first visit and reject a second navigation
      // to /login from the same context.
      const baseOrigin = new URL(ctx.page.url()).origin;
      const loginUrl = new URL(auth.login_url, baseOrigin).toString();
      const freshContext = await ctx.page.context().browser()!.newContext({ ignoreHTTPSErrors: true });
      const freshPage = await freshContext.newPage();
      try {
        await freshPage.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: 10_000 });
        await fillLogin(freshPage, credentials);
        await freshPage.waitForURL((u) => !u.toString().includes(auth.login_url), { timeout: 15_000 }).catch(() => {});
        await freshPage.locator(auth.success_selector).waitFor({ state: "visible", timeout: 10_000 });
      } catch (e: unknown) {
        const urlAfter = freshPage.url();
        const titleAfter = await freshPage.title().catch(() => "");
        issues.push({
          route,
          viewport,
          message: `auth flow failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)} (post-login url=${urlAfter}, title="${titleAfter}")`,
          severity: "error",
        });
      } finally {
        await freshContext.close().catch(() => {});
      }
    }

    const duration = Math.round(performance.now() - start);
    return emptyResult(authFlow.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
  },
};

function routeRequiresAuth(auth: AuthConfig, route: string): boolean {
  if (auth.protected_routes === undefined) return true;
  return auth.protected_routes.includes(route);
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
