import type { Issue, Manifest, Viewport } from "../schemas.js";
import { isSameOrigin } from "../util/origin.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

/**
 * Cache-Control validation on static assets. Distinguishes hashed
 * (content-addressed) assets from unhashed:
 *   - hashed:   URL contains a content-hash segment (Vite/Webpack/Next/Astro
 *               conventions). Should be cached aggressively + immutable.
 *   - unhashed: e.g. /favicon.ico, /robots.txt. Should be cached moderately
 *               but `no-store` is wrong for assets that almost never change.
 *
 * Skips main-document HTML (correctly should NOT be aggressively cached;
 * flagging would be an anti-finding) and cross-origin third-party scripts
 * (out of consumer control). Aligned with Lighthouse "uses-long-cache-ttl"
 * and RFC 9111.
 *
 * Tier P2: caching posture is performance + cost — meaningful, but not a
 * revenue-blocker for most consumers. Override via tier_overrides.
 */

const DEFAULT_HASHED_MIN = 31_536_000; // 1 year
const DEFAULT_UNHASHED_MIN = 3600; // 1 hour

const HASHED_RESOURCE_TYPES: ReadonlySet<string> = new Set(["script", "stylesheet", "image", "font"]);

const HASH_PATTERNS: readonly RegExp[] = [
  // Vite / Astro / Rollup: filename ends in `-<8+hex>.<ext>` or `.<8+hex>.<ext>`
  /[-.][a-f0-9]{8,}\.(?:js|css|mjs|woff2?|ttf|otf|eot|png|jpg|jpeg|webp|avif|gif|svg|ico)(?:\?.*)?$/i,
  // Next.js: `_next/static/chunks/<anything>` is content-addressed by build pipeline
  /\/_next\/static\/(?:chunks|css|media|webpack)\//i,
  // Astro: `_astro/<name>.<hash>.<ext>`
  /\/_astro\//i,
];

export function isHashedAssetUrl(url: string): boolean {
  return HASH_PATTERNS.some((re) => re.test(url));
}

interface ParsedCacheControl {
  raw: string;
  directives: Map<string, string | true>;
  max_age_seconds: number | null;
  no_store: boolean;
  no_cache: boolean;
  immutable: boolean;
  is_public: boolean;
  is_private: boolean;
}

export function parseCacheControl(raw: string): ParsedCacheControl {
  const directives = new Map<string, string | true>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      directives.set(trimmed.toLowerCase(), true);
    } else {
      directives.set(
        trimmed.slice(0, eq).trim().toLowerCase(),
        trimmed
          .slice(eq + 1)
          .trim()
          .replace(/^"(.*)"$/, "$1"),
      );
    }
  }
  const ageRaw = directives.get("max-age");
  let maxAge: number | null = null;
  if (typeof ageRaw === "string") {
    const n = Number.parseInt(ageRaw, 10);
    if (!Number.isNaN(n) && n >= 0) maxAge = n;
  }
  return {
    raw,
    directives,
    max_age_seconds: maxAge,
    no_store: directives.get("no-store") === true,
    no_cache: directives.get("no-cache") === true || typeof directives.get("no-cache") === "string",
    immutable: directives.get("immutable") === true,
    is_public: directives.get("public") === true,
    is_private: directives.get("private") === true,
  };
}

interface AssetRow {
  url: string;
  resource_type: string;
  hashed: boolean;
  cache_control: string | null;
  verdict: "PASS" | "WARN" | "FAIL";
  reason: string;
}

export const cacheHeaders: Check = {
  id: "cache-headers",
  tier: "P2",
  viewport_agnostic: true,
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.expectations?.cache_headers ?? {};
    const hashedMin = cfg.hashed_min_max_age_seconds ?? DEFAULT_HASHED_MIN;
    const unhashedMin = cfg.unhashed_min_max_age_seconds ?? DEFAULT_UNHASHED_MIN;
    const skipResourceTypes = new Set(cfg.disabled_for_resource_types ?? []);

    let pageBase: URL;
    try {
      pageBase = new URL(ctx.page.url());
    } catch {
      return emptyResult(cacheHeaders.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const issues: Issue[] = [];
    const rows: AssetRow[] = [];
    let suppressed = 0;
    let assetsExamined = 0;

    for (const ev of ctx.networkEvents) {
      if (ev.response === null || ev.failed) continue;
      const status = ev.response.status();
      if (status >= 400) continue;

      const resourceType = ev.request.resourceType();
      if (!HASHED_RESOURCE_TYPES.has(resourceType)) continue;
      if (skipResourceTypes.has(resourceType as "script" | "stylesheet" | "image" | "font")) continue;

      const url = ev.request.url();
      // Same-origin only: we have no opinion about a third party's caching policy.
      if (!isSameOrigin(url, pageBase)) continue;

      assetsExamined += 1;
      const headers = await safeAllHeaders(ev.response);
      const cacheControlRaw = headers["cache-control"];
      const vary = headers["vary"] ?? "";
      // Vary: * indicates intentional per-request personalization; skip caching policy enforcement.
      if (vary.trim() === "*") continue;

      const hashed = isHashedAssetUrl(url);
      const row: AssetRow = {
        url,
        resource_type: resourceType,
        hashed,
        cache_control: cacheControlRaw ?? null,
        verdict: "PASS",
        reason: "",
      };

      if (cacheControlRaw === undefined) {
        if (hashed) {
          row.verdict = "FAIL";
          row.reason = "missing Cache-Control on hashed asset";
          pushIssue(
            issues,
            manifest,
            route,
            viewport,
            `cache-headers: hashed asset '${url}' has no Cache-Control — content-addressed assets should be 'public, max-age=${hashedMin}, immutable' to eliminate revalidation cost`,
            "error",
            url,
            (n) => (suppressed += n),
          );
        } else {
          row.verdict = "WARN";
          row.reason = "missing Cache-Control on unhashed asset";
          pushIssue(
            issues,
            manifest,
            route,
            viewport,
            `cache-headers: unhashed asset '${url}' has no Cache-Control — consider declaring an explicit policy (some CDNs apply unsafe defaults)`,
            "warning",
            url,
            (n) => (suppressed += n),
          );
        }
        rows.push(row);
        continue;
      }

      const parsed = parseCacheControl(cacheControlRaw);

      if (parsed.no_store) {
        if (hashed) {
          row.verdict = "FAIL";
          row.reason = "no-store on hashed asset defeats content-hashing";
          pushIssue(
            issues,
            manifest,
            route,
            viewport,
            `cache-headers: hashed asset '${url}' has 'no-store' — defeats the entire purpose of content hashing in build output`,
            "error",
            url,
            (n) => (suppressed += n),
          );
        } else {
          row.verdict = "FAIL";
          row.reason = "no-store on unhashed asset forces re-fetch every load";
          pushIssue(
            issues,
            manifest,
            route,
            viewport,
            `cache-headers: unhashed asset '${url}' has 'no-store' — forcing re-fetch every load for an asset that rarely changes`,
            "error",
            url,
            (n) => (suppressed += n),
          );
        }
        rows.push(row);
        continue;
      }

      if (hashed && parsed.no_cache) {
        row.verdict = "FAIL";
        row.reason = "no-cache on hashed asset forces revalidation roundtrip";
        pushIssue(
          issues,
          manifest,
          route,
          viewport,
          `cache-headers: hashed asset '${url}' has 'no-cache' — forces a revalidation roundtrip on every load despite the URL being content-addressed`,
          "error",
          url,
          (n) => (suppressed += n),
        );
        rows.push(row);
        continue;
      }

      if (hashed) {
        if (parsed.max_age_seconds === null || parsed.max_age_seconds < hashedMin) {
          row.verdict = "WARN";
          row.reason = `max-age=${parsed.max_age_seconds ?? "(absent)"} below threshold ${hashedMin}`;
          pushIssue(
            issues,
            manifest,
            route,
            viewport,
            `cache-headers: hashed asset '${url}' has max-age=${parsed.max_age_seconds ?? "(absent)"} (< ${hashedMin}); content-addressed assets are by definition unchangeable at this URL`,
            "warning",
            url,
            (n) => (suppressed += n),
          );
        }
        if (!parsed.immutable && row.verdict === "PASS") {
          row.verdict = "WARN";
          row.reason = "missing 'immutable' keyword";
          pushIssue(
            issues,
            manifest,
            route,
            viewport,
            `cache-headers: hashed asset '${url}' missing 'immutable' keyword — modern browsers will still revalidate on reload without it`,
            "warning",
            url,
            (n) => (suppressed += n),
          );
        }
      } else {
        if (parsed.max_age_seconds !== null && parsed.max_age_seconds < unhashedMin) {
          row.verdict = "WARN";
          row.reason = `max-age=${parsed.max_age_seconds} below threshold ${unhashedMin}`;
          pushIssue(
            issues,
            manifest,
            route,
            viewport,
            `cache-headers: unhashed asset '${url}' has max-age=${parsed.max_age_seconds} (< ${unhashedMin}); consider raising for assets that change rarely`,
            "warning",
            url,
            (n) => (suppressed += n),
          );
        }
      }

      rows.push(row);
    }

    const duration = Math.round(performance.now() - start);
    const failed = issues.some((i) => i.severity === "error");
    const status = assetsExamined === 0 ? "PASS" : failed ? "FAIL" : "PASS";
    const result = emptyResult(cacheHeaders.id, status, issues, duration);
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    result.details = {
      assets_examined: assetsExamined,
      hashed_count: rows.filter((r) => r.hashed).length,
      unhashed_count: rows.filter((r) => !r.hashed).length,
      hashed_min_max_age_seconds: hashedMin,
      unhashed_min_max_age_seconds: unhashedMin,
      verdicts: rows.slice(0, 20),
    };
    return result;
  },
};

async function safeAllHeaders(response: {
  allHeaders: () => Promise<Record<string, string>>;
}): Promise<Record<string, string>> {
  try {
    const raw = await response.allHeaders();
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) out[k.toLowerCase()] = v;
    return out;
  } catch {
    return {};
  }
}

function pushIssue(
  issues: Issue[],
  manifest: Manifest,
  route: string,
  viewport: Viewport,
  message: string,
  severity: "error" | "warning",
  location: string,
  onSuppressed: (n: number) => void,
): void {
  const sup = matchSuppression(manifest, cacheHeaders.id, route, viewport, message);
  if (sup.matched) {
    onSuppressed(1);
    return;
  }
  issues.push({ route, viewport, message, location, severity });
}
