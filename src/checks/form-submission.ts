import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult } from "./types.js";

export const formSubmission: Check = {
  id: "form-submission",
  tier: "P0",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const decl = (manifest.forms ?? []).find((f) => f.path === route);
    if (decl === undefined) {
      return emptyResult(formSubmission.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const issues: Issue[] = [];
    try {
      for (const [selector, value] of Object.entries(decl.fields ?? {})) {
        await ctx.page.locator(selector).first().fill(value);
      }

      if (decl.submit_mode === "skip") {
        const duration = Math.round(performance.now() - start);
        return emptyResult(formSubmission.id, "PASS", [], duration);
      }

      await ctx.page.locator('button[type="submit"], input[type="submit"]').first().click();

      if (decl.expect_after_submit !== null && decl.expect_after_submit !== undefined) {
        if (decl.expect_after_submit.startsWith("/")) {
          await ctx.page.waitForURL((u) => new URL(u.toString()).pathname === decl.expect_after_submit, {
            timeout: 10_000,
          });
        } else {
          await ctx.page.locator(decl.expect_after_submit).waitFor({ state: "visible", timeout: 10_000 });
        }
      }
    } catch (e: unknown) {
      issues.push({
        route,
        viewport,
        message: `form submission failed: ${e instanceof Error ? e.message : String(e)}`,
        severity: "error",
      });
    }

    const duration = Math.round(performance.now() - start);
    return emptyResult(formSubmission.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
  },
};
