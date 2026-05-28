import type { Issue } from "../schemas.js";
import { isBeaconHost } from "../util/beacons.js";
import { isSameOrigin } from "../util/origin.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * `net::ERR_ABORTED` on media (<video>, <audio>) is almost always benign:
 * browsers abort media requests during autoplay-blocked scenarios, when
 * `preload="none"` is set, when the user navigates away before playback,
 * or when the poster image is used and the video itself never downloads.
 * Flagging these as network errors produces noise, not signal. Real media
 * breakage surfaces as 404/5xx on the resource instead, which the
 * response-status branch below catches.
 */
function isBenignMediaAbort(ev: {
  request: { resourceType: () => string; failure?: () => { errorText: string } | null };
}): boolean {
  if (ev.request.resourceType() !== "media") return false;
  const text = ev.request.failure?.()?.errorText ?? "";
  return text.includes("ABORTED");
}

export const networkErrors: Check = {
  id: "network-errors",
  tier: "P1",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const issues: Issue[] = [];
    let suppressed = 0;
    const base = new URL(ctx.page.url());

    for (const ev of ctx.networkEvents) {
      if (ev.failed) {
        const url = ev.request.url();
        if (isBeaconHost(url)) continue;
        if (isBenignMediaAbort(ev as Parameters<typeof isBenignMediaAbort>[0])) continue;
        const msg = `request failed: ${ev.request.method()} ${url}`;
        const sup = matchSuppression(manifest, networkErrors.id, route, viewport, msg);
        if (sup.matched) {
          suppressed += 1;
          continue;
        }
        issues.push({ route, viewport, message: msg, location: url, severity: "error" });
        continue;
      }
      const res = ev.response;
      if (res === null) continue;
      const status = res.status();
      if (status < 400) continue;
      const url = ev.request.url();
      const isMainDoc = ev.request.resourceType() === "document" && url === ctx.page.url();
      if (!isSameOrigin(url, base) && !isMainDoc) continue;
      const msg = `HTTP ${status}: ${ev.request.method()} ${url}`;
      const sup = matchSuppression(manifest, networkErrors.id, route, viewport, msg);
      if (sup.matched) {
        suppressed += 1;
        continue;
      }
      issues.push({ route, viewport, message: msg, location: url, severity: "error" });
    }

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(networkErrors.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    return result;
  },
};
