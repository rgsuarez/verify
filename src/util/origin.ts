/**
 * Origin / cross-origin helpers shared across checks.
 *
 * Lifted from network-errors.ts (sameOrigin) and api-contract.ts
 * (deriveServerOrigin) so cors-config, cache-headers, and
 * third-party-resilience can share one implementation. Kept pure: no I/O,
 * no logging, no Playwright types.
 */

export interface OriginParts {
  origin: string;
  hostname: string;
  protocol: string;
  port: string;
}

/**
 * Parse a URL and return its origin parts. Returns null if the input is not
 * a valid absolute URL — callers decide whether to skip or surface as error.
 */
export function parseOriginSafe(candidate: string): OriginParts | null {
  try {
    const u = new URL(candidate);
    return { origin: u.origin, hostname: u.hostname, protocol: u.protocol, port: u.port };
  } catch {
    return null;
  }
}

/**
 * True iff `candidate` resolves to the same origin as `base` (scheme + host
 * + port match exactly). Returns false on parse failure of either input.
 *
 * `base` is pre-parsed (URL instance) for the common case where the caller
 * iterates many candidates against one base — avoid the URL allocation per
 * iteration.
 */
export function isSameOrigin(candidate: string, base: URL): boolean {
  try {
    return new URL(candidate).origin === base.origin;
  } catch {
    return false;
  }
}

/**
 * Convenience inverse of isSameOrigin. Reads more naturally in
 * cross-origin-filtering contexts.
 */
export function isCrossOrigin(candidate: string, base: URL): boolean {
  return !isSameOrigin(candidate, base);
}

/**
 * Comparison primitive — returns the structural relationship between two
 * origin strings. Used by cors-config to decide whether the api origin
 * differs from the web origin (which is what triggers a preflight).
 */
export function compareOrigins(
  a: string,
  b: string,
): { isSameOrigin: boolean; aOrigin: string | null; bOrigin: string | null } {
  const ap = parseOriginSafe(a);
  const bp = parseOriginSafe(b);
  if (ap === null || bp === null)
    return { isSameOrigin: false, aOrigin: ap?.origin ?? null, bOrigin: bp?.origin ?? null };
  return { isSameOrigin: ap.origin === bp.origin, aOrigin: ap.origin, bOrigin: bp.origin };
}

/**
 * Resolve the origin from an OpenAPI document's first declared server URL.
 * Returns undefined if no servers[] is present. Returns the raw URL if it
 * is relative (caller must handle).
 *
 * Lifted from api-contract.ts deriveServerOrigin().
 */
export function deriveServerOrigin(spec: { servers?: Array<{ url: string }> }): string | undefined {
  const first = spec.servers?.[0]?.url;
  if (first === undefined) return undefined;
  try {
    return new URL(first).origin;
  } catch {
    return first;
  }
}
