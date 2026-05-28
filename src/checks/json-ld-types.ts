/**
 * Minimal schema.org type expectations bundled into verify.
 *
 * For each well-known `@type` the consumer is likely to ship, the entry
 * lists the fields Google Rich Results actually requires (the ones that
 * matter for indexing). Missing required fields cause Google to silently
 * drop the structured data — the kind of compound SEO loss that basic
 * presence-only HTML checks can't catch.
 *
 * This is intentionally a tiny curated index, not the full schema.org
 * vocabulary. Bundling the full vocabulary (~5 MB) would balloon the
 * package and provide diminishing returns. Add new types here as
 * consumers ship them.
 *
 * Source of truth: https://developers.google.com/search/docs/appearance/structured-data
 */

export interface TypeExpectation {
  /** Field names that must be present (Google's "Required properties") */
  required: string[];
  /** Field names that are recommended but not required ("Recommended properties") */
  recommended?: string[];
  /** Optional human-friendly descriptor for messages */
  description?: string;
}

export const SCHEMA_ORG_TYPE_INDEX: Record<string, TypeExpectation> = {
  Organization: {
    required: ["name"],
    recommended: ["url", "logo", "sameAs"],
    description: "general business / org entity",
  },
  LocalBusiness: {
    required: ["name", "address"],
    recommended: ["telephone", "url", "openingHours", "image"],
    description: "physical business location with address",
  },
  HomeAndConstructionBusiness: {
    required: ["name", "address"],
    recommended: ["telephone", "url", "areaServed", "founder", "knowsAbout"],
    description: "subtype of LocalBusiness for construction/home services",
  },
  Product: {
    required: ["name"],
    recommended: ["image", "description", "brand", "offers", "aggregateRating", "review"],
    description: "product listing for shopping rich results",
  },
  Article: {
    required: ["headline", "datePublished", "author"],
    recommended: ["dateModified", "image", "publisher"],
    description: "blog post / article — required for Top Stories",
  },
  NewsArticle: {
    required: ["headline", "datePublished", "author"],
    recommended: ["dateModified", "image", "publisher"],
    description: "news article subtype",
  },
  BlogPosting: {
    required: ["headline", "datePublished", "author"],
    recommended: ["dateModified", "image", "publisher"],
    description: "blog post subtype",
  },
  BreadcrumbList: {
    required: ["itemListElement"],
    description: "breadcrumb trail — needs ListItem children with position+name+item",
  },
  FAQPage: {
    required: ["mainEntity"],
    description: "FAQ rich results — mainEntity is array of Question+acceptedAnswer",
  },
  Person: {
    required: ["name"],
    recommended: ["jobTitle", "url", "image", "sameAs"],
  },
  Service: {
    required: ["name"],
    recommended: ["provider", "areaServed", "description"],
  },
  WebSite: {
    required: ["name", "url"],
    recommended: ["potentialAction"],
  },
  WebPage: {
    required: ["name"],
    recommended: ["url", "description"],
  },
};

export interface JsonLdValidationFinding {
  index: number; // which <script> block (0-based)
  type: string | null; // declared @type, or null if missing
  severity: "error" | "warning";
  message: string;
}

/**
 * Validate one parsed JSON-LD block against the bundled type index.
 * Returns zero or more findings. Pure function — no I/O.
 */
export function validateJsonLdBlock(block: unknown, index: number): JsonLdValidationFinding[] {
  const findings: JsonLdValidationFinding[] = [];
  if (block === null || typeof block !== "object") {
    findings.push({
      index,
      type: null,
      severity: "error",
      message: `JSON-LD block ${index} is not an object`,
    });
    return findings;
  }
  // schema.org allows top-level @graph wrapping; recurse into each entry.
  if (Array.isArray((block as { "@graph"?: unknown })["@graph"])) {
    const graph = (block as { "@graph": unknown[] })["@graph"];
    for (let i = 0; i < graph.length; i += 1) {
      findings.push(...validateJsonLdBlock(graph[i], index));
    }
    return findings;
  }
  const ld = block as Record<string, unknown>;

  // @context check: should reference schema.org. Tolerate variants like
  // ["http://schema.org", { "x": "..." }] or just "https://schema.org".
  const ctx = ld["@context"];
  const ctxStr = typeof ctx === "string" ? ctx : Array.isArray(ctx) ? ctx.find((v) => typeof v === "string") : null;
  if (typeof ctxStr !== "string" || !/schema\.org/i.test(ctxStr)) {
    findings.push({
      index,
      type: null,
      severity: "error",
      message: `JSON-LD block ${index}: missing or non-schema.org @context (got: ${JSON.stringify(ctx)?.slice(0, 60)})`,
    });
  }

  const rawType = ld["@type"];
  // Multi-type (array) is valid in JSON-LD; check the first known one.
  const types = Array.isArray(rawType) ? rawType : rawType !== undefined ? [rawType] : [];
  if (types.length === 0) {
    findings.push({
      index,
      type: null,
      severity: "error",
      message: `JSON-LD block ${index}: missing @type`,
    });
    return findings;
  }
  const stringTypes = types.filter((t): t is string => typeof t === "string");
  // Check the first declared type that we know about.
  const knownType = stringTypes.find((t) => SCHEMA_ORG_TYPE_INDEX[t] !== undefined);
  if (knownType === undefined) {
    // Unknown types aren't an error — schema.org has hundreds and we
    // bundle a curated subset. Just note for visibility on warnings.
    return findings;
  }
  const expectation = SCHEMA_ORG_TYPE_INDEX[knownType]!;

  for (const required of expectation.required) {
    if (ld[required] === undefined || isEmptyValue(ld[required])) {
      findings.push({
        index,
        type: knownType,
        severity: "error",
        message: `JSON-LD ${knownType}: missing required field '${required}'`,
      });
    }
  }
  return findings;
}

function isEmptyValue(v: unknown): boolean {
  if (v === null) return true;
  if (typeof v === "string") return v.trim().length === 0;
  if (Array.isArray(v)) return v.length === 0;
  return false;
}
