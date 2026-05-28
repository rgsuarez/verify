import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult } from "./types.js";

export const canonicalHost: Check = {
  id: "canonical-host",
  tier: "P0",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const allowed = manifest.expectations?.canonical_hosts ?? [];
    if (allowed.length === 0) {
      return emptyResult(canonicalHost.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const canonical = await ctx.page
      .evaluate(() => document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null)
      .catch(() => null);

    const issues: Issue[] = [];
    if (canonical === null || canonical === "") {
      issues.push({ route, viewport, message: "link[rel=canonical] missing", severity: "error" });
    } else {
      try {
        const host = new URL(canonical).hostname;
        if (!allowed.includes(host)) {
          issues.push({
            route,
            viewport,
            message: `canonical host '${host}' not in allowlist [${allowed.join(", ")}]`,
            location: canonical,
            severity: "error",
          });
        }
      } catch {
        issues.push({
          route,
          viewport,
          message: `canonical URL unparseable: ${canonical}`,
          location: canonical,
          severity: "error",
        });
      }
    }

    const duration = Math.round(performance.now() - start);
    return emptyResult(canonicalHost.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
  },
};
