/**
 * Known analytics / advertising / RUM beacon hosts. These use
 * navigator.sendBeacon() or keepalive fetch and commonly show up as
 * "requestfailed" when the page unloads, but the data reaches the
 * collector — flagging them as network errors is a false positive.
 *
 * Lifted from network-errors.ts so third-party-resilience can reuse the
 * same exemption list (a beacon host's failure shouldn't be a "site
 * depends on this script" finding — by definition the site is designed to
 * tolerate beacon failures).
 *
 * If a site uses an analytics provider not on this list, add it here. A
 * separate per-site exemption is wrong — analytics hosts are universal
 * cross-site concerns.
 */
export const BEACON_HOST_PATTERNS: readonly RegExp[] = [
  /^www\.google-analytics\.com$/,
  /^analytics\.google\.com$/,
  /^stats\.g\.doubleclick\.net$/,
  /^region\d+\.google-analytics\.com$/,
  /^www\.googletagmanager\.com$/,
  /^www\.google\.com$/, // /ccm/collect, /pagead, /rmkt, /conversion
  /^googleads\.g\.doubleclick\.net$/,
  /^pagead2\.googlesyndication\.com$/,
  /^www\.facebook\.com$/, // Meta Pixel /tr
  /^connect\.facebook\.net$/,
  /^analytics\.tiktok\.com$/,
  /^bat\.bing\.com$/, // Microsoft Ads UET
  /^px\.ads\.linkedin\.com$/,
  /^cdn\.segment\.com$/,
  /^api\.segment\.io$/,
  /^events\.hubapi\.com$/,
];

/**
 * True iff the URL's hostname matches any known beacon-host pattern.
 * Returns false on URL parse failure.
 */
export function isBeaconHost(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return BEACON_HOST_PATTERNS.some((re) => re.test(host));
  } catch {
    return false;
  }
}
