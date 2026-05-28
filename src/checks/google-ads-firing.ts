import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult } from "./types.js";

const ADS_GTAG = /\/gtag\/js\?id=(AW-[0-9]+)/;
const ADS_CONVERSION = /\/pagead\/|\/conversion|\/ccm\//;

export const googleAdsFiring: Check = {
  id: "google-ads-firing",
  tier: "P1",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const expected = manifest.expectations?.google_ads_ids ?? [];
    if (expected.length === 0) {
      return emptyResult(googleAdsFiring.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const detected = new Set<string>();
    for (const ev of ctx.networkEvents) {
      const url = ev.request.url();
      const m = ADS_GTAG.exec(url);
      if (m?.[1] !== undefined) detected.add(m[1]);
      if (ADS_CONVERSION.test(url)) {
        const tid = new URL(url).searchParams.get("id");
        if (tid !== null && tid.startsWith("AW-")) detected.add(tid);
      }
    }

    const missing = expected.filter((id) => !detected.has(id));
    const issues: Issue[] = missing.map((id) => ({
      route,
      viewport,
      message: `expected Google Ads id '${id}' did not fire`,
      severity: "error",
    }));

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(googleAdsFiring.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    result.details = { expected, detected: Array.from(detected) };
    return result;
  },
};
