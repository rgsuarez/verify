import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

export const forbiddenText: Check = {
  id: "forbidden-text",
  tier: "P1",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const patterns = manifest.expectations?.forbidden_text ?? [];
    if (patterns.length === 0) {
      return emptyResult(forbiddenText.id, "SKIP", [], Math.round(performance.now() - start));
    }

    let visibleText: string;
    try {
      visibleText = await ctx.page.evaluate(() => document.body?.innerText ?? "");
    } catch {
      visibleText = "";
    }

    const issues: Issue[] = [];
    let suppressed = 0;
    for (const p of patterns) {
      const matched = testPattern(p, visibleText);
      if (!matched) continue;
      const msg = `forbidden text found: ${p}`;
      const sup = matchSuppression(manifest, forbiddenText.id, route, viewport, msg);
      if (sup.matched) {
        suppressed += 1;
        continue;
      }
      issues.push({
        route,
        viewport,
        message: msg,
        location: excerpt(visibleText, p),
        severity: "error",
      });
    }

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(forbiddenText.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    return result;
  },
};

function testPattern(pattern: string, haystack: string): boolean {
  if (pattern.startsWith("/") && pattern.endsWith("/") && pattern.length > 2) {
    try {
      return new RegExp(pattern.slice(1, -1)).test(haystack);
    } catch {
      return false;
    }
  }
  return haystack.includes(pattern);
}

function excerpt(text: string, pattern: string): string {
  const idx = text.indexOf(pattern);
  if (idx < 0) return "";
  const s = Math.max(0, idx - 30);
  const e = Math.min(text.length, idx + pattern.length + 30);
  return text.slice(s, e).replace(/\s+/g, " ");
}
