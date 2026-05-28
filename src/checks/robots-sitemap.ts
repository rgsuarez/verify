import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult } from "./types.js";

export const robotsSitemap: Check = {
  id: "robots-sitemap",
  tier: "P1",
  viewport_agnostic: true,
  async run(ctx, _manifest, route, viewport) {
    const start = performance.now();
    const issues: Issue[] = [];
    const origin = new URL(ctx.page.url()).origin;

    const robots = await safeFetch(`${origin}/robots.txt`);
    if (robots.status === "error") {
      issues.push({ route, message: `robots.txt fetch failed: ${robots.error}`, severity: "error" });
    } else if (robots.status === "not_found") {
      issues.push({ route, message: "robots.txt missing (404)", severity: "warning" });
    } else if (!robots.body.toLowerCase().includes("user-agent")) {
      issues.push({
        route,
        message: "robots.txt present but missing User-agent directive",
        severity: "warning",
      });
    }

    const sitemap = await safeFetch(`${origin}/sitemap.xml`);
    if (sitemap.status === "not_found") {
      issues.push({ route, message: "sitemap.xml missing (404)", severity: "warning" });
    } else if (
      sitemap.status === "ok" &&
      !sitemap.body.includes("<urlset") &&
      !sitemap.body.includes("<sitemapindex")
    ) {
      issues.push({
        route,
        message: "sitemap.xml present but not a valid urlset/sitemapindex",
        severity: "error",
      });
    }

    // viewport is always the primary one for this check; keep param to match interface
    void viewport;

    const hasErrors = issues.some((i) => i.severity === "error");
    const duration = Math.round(performance.now() - start);
    return emptyResult(robotsSitemap.id, hasErrors ? "FAIL" : issues.length > 0 ? "PASS" : "PASS", issues, duration);
  },
};

type FetchResult = { status: "ok"; body: string } | { status: "not_found" } | { status: "error"; error: string };

async function safeFetch(url: string): Promise<FetchResult> {
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (res.status === 404) return { status: "not_found" };
    if (!res.ok) return { status: "error", error: `HTTP ${res.status}` };
    return { status: "ok", body: await res.text() };
  } catch (e: unknown) {
    return { status: "error", error: e instanceof Error ? e.message : String(e) };
  }
}
