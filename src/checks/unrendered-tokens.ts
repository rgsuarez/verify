import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * Patterns that indicate template rendering leaked into visible text.
 *
 * The `literal-undefined` pattern uses a negative lookbehind to exclude
 * React Server Component marker tokens (`$undefined`, `$null`, `$D1`, etc.).
 * The `$` sigil is how React's streaming RSC payload references values;
 * those are almost never user-visible, but when they do appear via some
 * rendering edge case they are false positives for "the UI broke." A real
 * `undefined` leak is always standalone — never prefixed with `$`.
 */
const PATTERNS: Array<{ re: RegExp; name: string }> = [
  { re: /\{\{\s*[A-Za-z_][\w.]*\s*\}\}/g, name: "mustache-token" },
  { re: /(?<![$@])\$\{[A-Za-z_][\w.]*\}/g, name: "template-literal" },
  { re: /(?<!\$)\bundefined\b/g, name: "literal-undefined" },
];

export const unrenderedTokens: Check = {
  id: "unrendered-tokens",
  tier: "P0",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    let visibleText: string;
    try {
      visibleText = await ctx.page.evaluate(() => document.body?.innerText ?? "");
    } catch {
      visibleText = "";
    }

    const issues: Issue[] = [];
    let suppressed = 0;
    for (const { re, name } of PATTERNS) {
      const matches = visibleText.match(re);
      if (matches === null) continue;
      const unique = Array.from(new Set(matches));
      for (const m of unique) {
        const msg = `unrendered ${name}: ${m}`;
        const sup = matchSuppression(manifest, unrenderedTokens.id, route, viewport, msg);
        if (sup.matched) {
          suppressed += 1;
          continue;
        }
        issues.push({ route, viewport, message: msg, severity: "error" });
      }
    }

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(unrenderedTokens.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    return result;
  },
};
