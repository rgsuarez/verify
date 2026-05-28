/**
 * Deep structured-data validation for Google Rich Results eligibility.
 *
 * Offline by design. The "Rich Results Test" Google runs in their developer
 * tool has no stable public REST API; the tool is a first-party UI with no
 * documented endpoint. Hitting an undocumented endpoint in production would
 * leave verify brittle to UI changes.
 *
 * Instead we encode the published eligibility rules from
 * https://developers.google.com/search/docs/appearance/structured-data
 * as a table of per-type validators. This catches the compound-loss class
 * of bug where a block parses cleanly as JSON, declares a valid @type, has
 * all required properties — but misses a Rich Results-specific constraint
 * (Article.headline over 110 chars, Product with no offers/rating/review,
 * BreadcrumbList with a ListItem missing position, etc.).
 *
 * Each rule runs after the basic required-field validation in
 * json-ld-types.ts and only fires when the basic check passed.
 */

export interface RichResultsFinding {
  index: number;
  type: string;
  severity: "error" | "warning";
  richResultClass: string; // e.g., "Top Stories", "Product snippet"
  message: string;
}

export type RichResultsRule = (block: Record<string, unknown>, index: number) => RichResultsFinding[];

/**
 * Resolve the @type string for a block, tolerant of array form.
 */
function typeOf(block: Record<string, unknown>): string | null {
  const t = block["@type"];
  if (typeof t === "string") return t;
  if (Array.isArray(t)) {
    const first = t.find((v) => typeof v === "string");
    return typeof first === "string" ? first : null;
  }
  return null;
}

function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

const RULES: Record<string, RichResultsRule> = {
  Article: articleRule,
  NewsArticle: articleRule,
  BlogPosting: articleRule,
  Product: productRule,
  BreadcrumbList: breadcrumbListRule,
  FAQPage: faqPageRule,
  Recipe: recipeRule,
  VideoObject: videoObjectRule,
  Event: eventRule,
  JobPosting: jobPostingRule,
};

function articleRule(block: Record<string, unknown>, index: number): RichResultsFinding[] {
  const findings: RichResultsFinding[] = [];
  const type = typeOf(block) ?? "Article";
  const richClass = "Top Stories / Article rich result";

  const headline = asString(block.headline);
  if (headline !== null && headline.length > 110) {
    findings.push({
      index,
      type,
      severity: "warning",
      richResultClass: richClass,
      message: `${type}.headline is ${headline.length} chars (Top Stories truncates ≥110) — consider shortening for rich result eligibility`,
    });
  }

  // Article needs an image field for visual rich results on mobile; Google
  // recommends at least 1200px wide. We can't measure without fetching, but
  // a string URL or ImageObject with url is required.
  const image = block.image;
  if (image === undefined || (Array.isArray(image) && image.length === 0)) {
    findings.push({
      index,
      type,
      severity: "warning",
      richResultClass: richClass,
      message: `${type} missing 'image' — required for visual rich results on mobile SERP`,
    });
  }

  // publisher.name + publisher.logo required by Google for news attribution.
  const publisher = block.publisher as Record<string, unknown> | undefined;
  if (publisher !== undefined) {
    if (asString(publisher.name) === null) {
      findings.push({
        index,
        type,
        severity: "warning",
        richResultClass: richClass,
        message: `${type}.publisher.name missing — required for news/article attribution`,
      });
    }
    const logo = publisher.logo as Record<string, unknown> | undefined;
    if (logo === undefined || asString(logo.url) === null) {
      findings.push({
        index,
        type,
        severity: "warning",
        richResultClass: richClass,
        message: `${type}.publisher.logo.url missing — required for Top Stories logo`,
      });
    }
  }

  return findings;
}

function productRule(block: Record<string, unknown>, index: number): RichResultsFinding[] {
  const findings: RichResultsFinding[] = [];
  // Google requires at least ONE of: offers, review, aggregateRating. Missing
  // all three → the Product block won't produce any rich result.
  const hasOffers = block.offers !== undefined;
  const hasReview = block.review !== undefined;
  const hasAggregateRating = block.aggregateRating !== undefined;
  if (!hasOffers && !hasReview && !hasAggregateRating) {
    findings.push({
      index,
      type: "Product",
      severity: "error",
      richResultClass: "Product snippet",
      message:
        "Product must declare at least one of offers, review, aggregateRating — none present, rich result will not render",
    });
  }
  if (hasOffers) {
    const offers = block.offers as Record<string, unknown> | Record<string, unknown>[];
    const first = Array.isArray(offers) ? offers[0] : offers;
    if (first !== undefined) {
      if (first.price === undefined && first.lowPrice === undefined) {
        findings.push({
          index,
          type: "Product",
          severity: "error",
          richResultClass: "Product snippet",
          message: "Product.offers missing price (or lowPrice for AggregateOffer)",
        });
      }
      if (asString(first.priceCurrency) === null) {
        findings.push({
          index,
          type: "Product",
          severity: "error",
          richResultClass: "Product snippet",
          message: "Product.offers.priceCurrency missing — required (ISO 4217, e.g., 'USD')",
        });
      }
    }
  }
  return findings;
}

function breadcrumbListRule(block: Record<string, unknown>, index: number): RichResultsFinding[] {
  const findings: RichResultsFinding[] = [];
  const items: unknown[] = Array.isArray(block.itemListElement) ? (block.itemListElement as unknown[]) : [];
  if (!Array.isArray(block.itemListElement)) {
    findings.push({
      index,
      type: "BreadcrumbList",
      severity: "error",
      richResultClass: "Breadcrumbs",
      message: "BreadcrumbList.itemListElement must be an array",
    });
    return findings;
  }
  for (let i = 0; i < items.length; i += 1) {
    const item: unknown = items[i];
    if (item === null || typeof item !== "object") {
      findings.push({
        index,
        type: "BreadcrumbList",
        severity: "error",
        richResultClass: "Breadcrumbs",
        message: `BreadcrumbList.itemListElement[${i}] is not an object`,
      });
      continue;
    }
    const li = item as Record<string, unknown>;
    if (typeof li.position !== "number") {
      findings.push({
        index,
        type: "BreadcrumbList",
        severity: "error",
        richResultClass: "Breadcrumbs",
        message: `BreadcrumbList.itemListElement[${i}].position must be a number`,
      });
    }
    if (asString(li.name) === null && asString((li.item as Record<string, unknown> | undefined)?.name) === null) {
      findings.push({
        index,
        type: "BreadcrumbList",
        severity: "error",
        richResultClass: "Breadcrumbs",
        message: `BreadcrumbList.itemListElement[${i}] missing name (or item.name)`,
      });
    }
  }
  return findings;
}

function faqPageRule(block: Record<string, unknown>, index: number): RichResultsFinding[] {
  const findings: RichResultsFinding[] = [];
  const mainEntity = block.mainEntity;
  const list = Array.isArray(mainEntity) ? mainEntity : mainEntity !== undefined ? [mainEntity] : [];
  if (list.length === 0) {
    findings.push({
      index,
      type: "FAQPage",
      severity: "error",
      richResultClass: "FAQ rich result",
      message: "FAQPage.mainEntity must include at least one Question",
    });
    return findings;
  }
  for (let i = 0; i < list.length; i += 1) {
    const q = list[i] as Record<string, unknown>;
    if (q === null || typeof q !== "object") continue;
    if (asString(q.name) === null && asString(q.text) === null) {
      findings.push({
        index,
        type: "FAQPage",
        severity: "error",
        richResultClass: "FAQ rich result",
        message: `FAQPage Question[${i}] missing name/text (the question itself)`,
      });
    }
    const answer = q.acceptedAnswer as Record<string, unknown> | undefined;
    if (answer === undefined || asString(answer.text) === null) {
      findings.push({
        index,
        type: "FAQPage",
        severity: "error",
        richResultClass: "FAQ rich result",
        message: `FAQPage Question[${i}].acceptedAnswer.text missing (answer body)`,
      });
    }
  }
  return findings;
}

function recipeRule(block: Record<string, unknown>, index: number): RichResultsFinding[] {
  const findings: RichResultsFinding[] = [];
  const required: Array<[string, string]> = [
    ["image", "Recipe rich result (visual)"],
    ["recipeIngredient", "Recipe rich result (ingredient list)"],
    ["recipeInstructions", "Recipe rich result (step-by-step)"],
  ];
  for (const [field, richClass] of required) {
    if (block[field] === undefined) {
      findings.push({
        index,
        type: "Recipe",
        severity: "error",
        richResultClass: richClass,
        message: `Recipe.${field} missing — required for rich result`,
      });
    }
  }
  return findings;
}

function videoObjectRule(block: Record<string, unknown>, index: number): RichResultsFinding[] {
  const findings: RichResultsFinding[] = [];
  const required = ["name", "description", "thumbnailUrl", "uploadDate"];
  for (const field of required) {
    if (block[field] === undefined) {
      findings.push({
        index,
        type: "VideoObject",
        severity: "error",
        richResultClass: "Video rich result",
        message: `VideoObject.${field} missing — required for video rich result`,
      });
    }
  }
  return findings;
}

function eventRule(block: Record<string, unknown>, index: number): RichResultsFinding[] {
  const findings: RichResultsFinding[] = [];
  if (asString(block.name) === null) {
    findings.push({
      index,
      type: "Event",
      severity: "error",
      richResultClass: "Event rich result",
      message: "Event.name missing — required",
    });
  }
  if (asString(block.startDate) === null) {
    findings.push({
      index,
      type: "Event",
      severity: "error",
      richResultClass: "Event rich result",
      message: "Event.startDate missing — required (ISO 8601)",
    });
  }
  const location = block.location as Record<string, unknown> | undefined;
  if (location === undefined) {
    findings.push({
      index,
      type: "Event",
      severity: "error",
      richResultClass: "Event rich result",
      message: "Event.location missing — required (Place or VirtualLocation)",
    });
  }
  return findings;
}

function jobPostingRule(block: Record<string, unknown>, index: number): RichResultsFinding[] {
  const findings: RichResultsFinding[] = [];
  const required = ["title", "description", "datePosted", "hiringOrganization", "jobLocation"];
  for (const field of required) {
    if (block[field] === undefined) {
      findings.push({
        index,
        type: "JobPosting",
        severity: "error",
        richResultClass: "Job posting rich result",
        message: `JobPosting.${field} missing — required for job posting rich result`,
      });
    }
  }
  return findings;
}

/**
 * Validate a parsed JSON-LD block against Rich Results eligibility rules.
 * Returns zero or more findings. Pure function — no network.
 *
 * Handles @graph wrapping — recurses into each graph entry.
 */
export function validateRichResults(block: unknown, index: number): RichResultsFinding[] {
  if (block === null || typeof block !== "object") return [];
  const ld = block as Record<string, unknown>;
  const graph = ld["@graph"];
  if (Array.isArray(graph)) {
    return graph.flatMap((entry) => validateRichResults(entry, index));
  }
  const type = typeOf(ld);
  if (type === null) return [];
  const rule = RULES[type];
  if (rule === undefined) return [];
  return rule(ld, index);
}
