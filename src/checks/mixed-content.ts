import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

export const mixedContent: Check = {
  id: "mixed-content",
  tier: "P0",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const issues: Issue[] = [];
    let suppressed = 0;
    const pageUrl = ctx.page.url();
    if (!pageUrl.startsWith("https://")) {
      return emptyResult(mixedContent.id, "SKIP", [], Math.round(performance.now() - start));
    }

    for (const ev of ctx.networkEvents) {
      const url = ev.request.url();
      if (!url.startsWith("http://")) continue;
      const msg = `mixed content: http:// request from https:// page — ${url}`;
      const sup = matchSuppression(manifest, mixedContent.id, route, viewport, msg);
      if (sup.matched) {
        suppressed += 1;
        continue;
      }
      issues.push({ route, viewport, message: msg, location: url, severity: "error" });
    }

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(mixedContent.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    return result;
  },
};
