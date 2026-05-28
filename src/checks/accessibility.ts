import { AxeBuilder } from "@axe-core/playwright";

import type { AxeImpact, Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

const DEFAULT_TAGS = ["wcag2a", "wcag2aa"] as const;
const DEFAULT_THRESHOLD: AxeImpact = "serious";

const IMPACT_ORDER: Record<AxeImpact, number> = {
  minor: 0,
  moderate: 1,
  serious: 2,
  critical: 3,
};

/**
 * Deep accessibility audit via axe-core — the Deque rules engine that powers
 * Lighthouse's accessibility score and browser devtools. AI-built UIs
 * routinely hallucinate aria-labels, miss focus order, or break keyboard
 * navigation. This is the single biggest gap Playwright-alone can't close.
 *
 * Impact threshold semantics:
 *   - violations AT OR ABOVE threshold → reported as error (counts toward FAIL)
 *   - violations BELOW threshold → reported as warning (visible but non-FAIL)
 * Default threshold is "serious" — moderate/minor surface as advisory only.
 * Consumers can tighten via `expectations.accessibility.impact_threshold`.
 */
export const accessibility: Check = {
  id: "accessibility",
  tier: "P1",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.expectations?.accessibility ?? {};
    const tags = cfg.tags && cfg.tags.length > 0 ? cfg.tags : [...DEFAULT_TAGS];
    const threshold = cfg.impact_threshold ?? DEFAULT_THRESHOLD;
    const thresholdRank = IMPACT_ORDER[threshold];
    const disabledRules = new Set(cfg.disabled_rules ?? []);

    let axeRun;
    try {
      let builder = new AxeBuilder({ page: ctx.page }).withTags(tags);
      if (disabledRules.size > 0) builder = builder.disableRules(Array.from(disabledRules));
      axeRun = await builder.analyze();
    } catch (e: unknown) {
      // axe injection can fail on pages with strict CSP or about:blank redirects;
      // surface as ERROR so the operator sees it, but don't hang the run.
      return emptyResult(
        accessibility.id,
        "ERROR",
        [
          {
            route,
            viewport,
            message: `axe-core injection failed: ${e instanceof Error ? e.message : String(e)}`,
            severity: "error",
          },
        ],
        Math.round(performance.now() - start),
      );
    }

    const issues: Issue[] = [];
    let suppressed = 0;

    for (const violation of axeRun.violations) {
      const impact = (violation.impact ?? "minor") as AxeImpact;
      const isError = IMPACT_ORDER[impact] >= thresholdRank;
      // Cap selectors rendered per violation to 3 — keep the briefing scannable,
      // not a wall of matches. Remaining count shown in message suffix.
      const targets = violation.nodes.slice(0, 3).map((n) => n.target.join(" "));
      const more = violation.nodes.length > 3 ? ` (+${violation.nodes.length - 3} more)` : "";
      const location = targets.join(" | ") + more;
      const helpUrl = violation.helpUrl;
      const message = `[${impact}] ${violation.id}: ${violation.help} — ${helpUrl}`;

      const sup = matchSuppression(manifest, accessibility.id, route, viewport, message);
      if (sup.matched) {
        suppressed += 1;
        continue;
      }

      issues.push({
        route,
        viewport,
        message,
        location,
        severity: isError ? "error" : "warning",
      });
    }

    const duration = Math.round(performance.now() - start);
    const failed = issues.some((i) => i.severity === "error");
    const result = emptyResult(accessibility.id, failed ? "FAIL" : "PASS", issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    result.details = {
      axe_version: axeRun.testEngine.version,
      tags,
      threshold,
      violations_total: axeRun.violations.length,
      passes_total: axeRun.passes.length,
      incomplete_total: axeRun.incomplete.length,
    };
    return result;
  },
};
