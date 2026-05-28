import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult } from "./types.js";

const DEFAULT_MAX_LINKS_PER_PAGE = 25;
const SOFT_BUDGET_MS = 20_000;

export const brokenLinks: Check = {
  id: "broken-links",
  tier: "P3",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const origin = new URL(ctx.page.url()).origin;
    const rateLimitRps = manifest.crawl?.rate_limit_rps ?? 2;
    const delayMs = Math.ceil(1000 / rateLimitRps);
    const maxLinks = manifest.crawl?.max_pages ?? DEFAULT_MAX_LINKS_PER_PAGE;

    const hrefs = await ctx.page
      .evaluate(() =>
        Array.from(document.querySelectorAll("a[href]"))
          .map((a) => (a as HTMLAnchorElement).href)
          .filter((h) => h.startsWith("http")),
      )
      .catch(() => [] as string[]);

    const sameOrigin = Array.from(new Set(hrefs.filter((h) => h.startsWith(origin)))).slice(0, maxLinks);

    const issues: Issue[] = [];
    let checked = 0;
    for (const url of sameOrigin) {
      if (performance.now() - start > SOFT_BUDGET_MS) break;
      const res = await head(url);
      checked += 1;
      if (res.status >= 400) {
        issues.push({
          route,
          viewport,
          message: `broken link: ${res.status} ${url}`,
          location: url,
          severity: "error",
        });
      }
      await sleep(delayMs);
    }

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(brokenLinks.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    result.details = {
      checked_count: checked,
      total_links_found: hrefs.length,
      same_origin_found:
        sameOrigin.length + Math.max(0, hrefs.filter((h) => h.startsWith(origin)).length - sameOrigin.length),
      max_links_cap: maxLinks,
      soft_budget_ms: SOFT_BUDGET_MS,
    };
    return result;
  },
};

async function head(url: string): Promise<{ status: number }> {
  try {
    const res = await fetch(url, { method: "HEAD", redirect: "follow" });
    if (res.status === 405) {
      const get = await fetch(url, { method: "GET", redirect: "follow" });
      return { status: get.status };
    }
    return { status: res.status };
  } catch {
    return { status: 0 };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
