import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

const CSP_PATTERNS = [
  /Content Security Policy/i,
  /refused to execute inline/i,
  /refused to load the script/i,
  /refused to apply inline style/i,
  /refused to connect to/i,
  /blocked a frame with origin/i,
];

export const cspViolations: Check = {
  id: "csp-violations",
  tier: "P1",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const issues: Issue[] = [];
    let suppressed = 0;

    for (const msg of ctx.consoleMessages) {
      const text = msg.text();
      if (!CSP_PATTERNS.some((re) => re.test(text))) continue;
      const sup = matchSuppression(manifest, cspViolations.id, route, viewport, text);
      if (sup.matched) {
        suppressed += 1;
        continue;
      }
      issues.push({ route, viewport, message: `CSP violation: ${text}`, severity: "error" });
    }

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(cspViolations.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    return result;
  },
};
