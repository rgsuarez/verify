import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult } from "./types.js";

const GA4_COLLECT = /\/g\/collect\?|\/collect\?v=2/;
const GA4_GTAG = /\/gtag\/js\?id=(G-[A-Z0-9]+)/;

export const ga4Firing: Check = {
  id: "ga4-firing",
  tier: "P1",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const expected = manifest.expectations?.ga4_ids ?? [];
    if (expected.length === 0) {
      return emptyResult(ga4Firing.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const detected = new Set<string>();
    for (const ev of ctx.networkEvents) {
      const url = ev.request.url();
      const gtagMatch = GA4_GTAG.exec(url);
      if (gtagMatch?.[1] !== undefined) detected.add(gtagMatch[1]);
      if (GA4_COLLECT.test(url)) {
        const tid = new URL(url).searchParams.get("tid");
        if (tid !== null && tid !== "") detected.add(tid);
      }
    }

    const missing = expected.filter((id) => !detected.has(id));
    const issues: Issue[] = missing.map((id) => ({
      route,
      viewport,
      message: `expected GA4 id '${id}' did not fire`,
      severity: "error",
    }));

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(ga4Firing.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    result.details = { expected, detected: Array.from(detected) };
    return result;
  },
};
