import type { Issue } from "../schemas.js";
import { validateRichResults } from "../util/rich-results.js";
import type { Check } from "./types.js";
import { emptyResult } from "./types.js";
import { validateJsonLdBlock } from "./json-ld-types.js";

export const seoMeta: Check = {
  id: "seo-meta",
  tier: "P2",
  async run(ctx, _manifest, route, viewport) {
    const start = performance.now();
    const issues: Issue[] = [];

    const snapshot = await ctx.page
      .evaluate(() => {
        const attr = (sel: string, a: string): string | null => document.querySelector(sel)?.getAttribute(a) ?? null;
        const text = (sel: string): string | null => document.querySelector(sel)?.textContent?.trim() ?? null;
        return {
          title: text("title"),
          description: attr('meta[name="description"]', "content"),
          canonical: attr('link[rel="canonical"]', "href"),
          og_title: attr('meta[property="og:title"]', "content"),
          og_description: attr('meta[property="og:description"]', "content"),
          og_image: attr('meta[property="og:image"]', "content"),
          json_ld: Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map(
            (el) => el.textContent ?? "",
          ),
        };
      })
      .catch(() => null);

    if (snapshot === null) {
      return emptyResult(
        seoMeta.id,
        "ERROR",
        [{ route, viewport, message: "could not evaluate DOM for SEO metadata", severity: "error" }],
        Math.round(performance.now() - start),
      );
    }

    if (snapshot.title === null || snapshot.title.length === 0) {
      issues.push({ route, viewport, message: "missing <title>", severity: "error" });
    }
    if (snapshot.description === null || snapshot.description.length === 0) {
      issues.push({ route, viewport, message: "missing meta[name=description]", severity: "error" });
    }
    if (snapshot.canonical === null) {
      issues.push({ route, viewport, message: "missing link[rel=canonical]", severity: "error" });
    }
    if (snapshot.og_title === null) {
      issues.push({ route, viewport, message: "missing og:title", severity: "warning" });
    }
    if (snapshot.og_image === null) {
      issues.push({ route, viewport, message: "missing og:image", severity: "warning" });
    }
    for (let i = 0; i < snapshot.json_ld.length; i += 1) {
      const ld = snapshot.json_ld[i]!;
      let parsed: unknown;
      try {
        parsed = JSON.parse(ld);
      } catch (e: unknown) {
        issues.push({
          route,
          viewport,
          message: `invalid JSON-LD block ${i}: ${e instanceof Error ? e.message : String(e)}`,
          severity: "error",
        });
        continue;
      }
      // Schema.org type-aware validation: required fields per @type.
      // Catches the silent-rich-results-rejection class of bug.
      for (const f of validateJsonLdBlock(parsed, i)) {
        issues.push({
          route,
          viewport,
          message: f.message,
          severity: f.severity,
        });
      }
      // Rich Results eligibility deep validation: per-type constraints from
      // Google's published structured-data documentation. Catches compound-
      // loss bugs where basic validation passes but the block won't produce
      // a rich result (Product without offers/rating, Article.headline too
      // long, BreadcrumbList missing position, etc.).
      for (const f of validateRichResults(parsed, i)) {
        issues.push({
          route,
          viewport,
          message: `[rich-results: ${f.richResultClass}] ${f.message}`,
          severity: f.severity,
        });
      }
    }

    const failLevel = issues.some((i) => i.severity === "error") ? "FAIL" : "PASS";
    const duration = Math.round(performance.now() - start);
    const result = emptyResult(seoMeta.id, failLevel, issues, duration);
    result.details = { ...snapshot, json_ld_count: snapshot.json_ld.length };
    return result;
  },
};
