import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult } from "./types.js";

export const requiredText: Check = {
  id: "required-text",
  tier: "P2",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const required = manifest.expectations?.required_text ?? [];
    if (required.length === 0) {
      return emptyResult(requiredText.id, "SKIP", [], Math.round(performance.now() - start));
    }

    let visibleText: string;
    try {
      visibleText = await ctx.page.evaluate(() => document.body?.innerText ?? "");
    } catch {
      visibleText = "";
    }

    const issues: Issue[] = required
      .filter((s) => !visibleText.includes(s))
      .map((s) => ({ route, viewport, message: `required text missing: '${s}'`, severity: "error" }));

    const duration = Math.round(performance.now() - start);
    return emptyResult(requiredText.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
  },
};
