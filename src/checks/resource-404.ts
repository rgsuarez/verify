import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

const RESOURCE_TYPES = new Set(["image", "stylesheet", "script", "font", "media", "manifest"]);

export const resource404: Check = {
  id: "resource-404",
  tier: "P4",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const issues: Issue[] = [];
    let suppressed = 0;

    for (const ev of ctx.networkEvents) {
      if (ev.response === null) continue;
      const rt = ev.request.resourceType();
      if (!RESOURCE_TYPES.has(rt)) continue;
      if (ev.response.status() !== 404) continue;
      const url = ev.request.url();
      const msg = `404: ${rt} ${url}`;
      const sup = matchSuppression(manifest, resource404.id, route, viewport, msg);
      if (sup.matched) {
        suppressed += 1;
        continue;
      }
      issues.push({ route, viewport, message: msg, location: url, severity: "error" });
    }

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(resource404.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    return result;
  },
};
