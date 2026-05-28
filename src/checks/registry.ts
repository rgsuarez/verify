import type { Check } from "./types.js";
import { consoleErrors } from "./console-errors.js";
import { networkErrors } from "./network-errors.js";
import { resource404 } from "./resource-404.js";
import { mixedContent } from "./mixed-content.js";
import { cspViolations } from "./csp-violations.js";
import { securityHeaders } from "./security-headers.js";
import { ga4Firing } from "./ga4-firing.js";
import { googleAdsFiring } from "./google-ads-firing.js";
import { forbiddenText } from "./forbidden-text.js";
import { requiredText } from "./required-text.js";
import { unrenderedTokens } from "./unrendered-tokens.js";
import { seoMeta } from "./seo-meta.js";
import { canonicalHost } from "./canonical-host.js";
import { robotsSitemap } from "./robots-sitemap.js";
import { brokenLinks } from "./broken-links.js";
import { lighthouse } from "./lighthouse.js";
import { accessibility } from "./accessibility.js";
import { formSubmission } from "./form-submission.js";
import { authFlow } from "./auth-flow.js";
import { visualRegression } from "./visual-regression.js";
import { apiContract } from "./api-contract.js";
import { bundleSize } from "./bundle-size.js";
import { cacheHeaders } from "./cache-headers.js";
import { corsConfig } from "./cors-config.js";
import { corsPreflight } from "./cors-preflight.js";
import { dependencyCve } from "./dependency-cve.js";
import { retireJs } from "./retire-js.js";
import { signingCeremonyHappyPath } from "./signing-ceremony-happy-path.js";
import { stripeCheckoutLive } from "./stripe-checkout-live.js";
import { stripeCheckoutTest } from "./stripe-checkout-test.js";
import { thirdPartyResilience } from "./third-party-resilience.js";

/**
 * Ordered list of all checks. Orchestrator dispatches in this order.
 *
 * Order rationale:
 * 1. Fast data-inspection checks first (console, network) — fail cheap.
 * 2. DOM checks next (text scans, SEO).
 * 3. External-resource checks (links, robots/sitemap).
 * 4. Heavy state-changing checks last (auth, forms, lighthouse, visual).
 *
 * New checks append here. Deleting a check ID is a breaking change to the
 * report wire protocol (consumers may branch on `checks[].id`).
 */
export const ALL_CHECKS: readonly Check[] = Object.freeze([
  consoleErrors,
  networkErrors,
  resource404,
  mixedContent,
  cspViolations,
  securityHeaders,
  ga4Firing,
  googleAdsFiring,
  forbiddenText,
  requiredText,
  unrenderedTokens,
  seoMeta,
  canonicalHost,
  robotsSitemap,
  brokenLinks,
  lighthouse,
  accessibility,
  apiContract,
  bundleSize,
  cacheHeaders,
  corsConfig,
  corsPreflight,
  dependencyCve,
  retireJs,
  thirdPartyResilience,
  formSubmission,
  authFlow,
  stripeCheckoutTest,
  stripeCheckoutLive,
  signingCeremonyHappyPath,
  visualRegression,
]);

export function getCheckById(id: string): Check | undefined {
  return ALL_CHECKS.find((c) => c.id === id);
}
