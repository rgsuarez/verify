import { describe, expect, it } from "vitest";

import { validateRichResults } from "../../src/util/rich-results.js";

describe("validateRichResults", () => {
  it("returns no findings for unknown types", () => {
    const findings = validateRichResults({ "@type": "SoftwareApplication", name: "X" }, 0);
    expect(findings).toHaveLength(0);
  });

  it("Article: warns when headline exceeds 110 chars (Top Stories truncation)", () => {
    const block = {
      "@type": "Article",
      headline: "A".repeat(115),
      image: "https://x.test/image.jpg",
      publisher: { name: "X", logo: { url: "https://x.test/logo.png" } },
    };
    const findings = validateRichResults(block, 0);
    expect(findings.some((f) => /Top Stories truncates/.test(f.message))).toBe(true);
  });

  it("Article: warns when image is missing", () => {
    const block = {
      "@type": "Article",
      headline: "Short headline",
      publisher: { name: "X", logo: { url: "https://x.test/logo.png" } },
    };
    const findings = validateRichResults(block, 0);
    expect(findings.some((f) => /missing 'image'/.test(f.message))).toBe(true);
  });

  it("Article: warns when publisher.logo.url missing", () => {
    const block = {
      "@type": "Article",
      headline: "Short",
      image: "https://x.test/image.jpg",
      publisher: { name: "X" },
    };
    const findings = validateRichResults(block, 0);
    expect(findings.some((f) => /publisher\.logo\.url/.test(f.message))).toBe(true);
  });

  it("Product: FAILs when missing offers/review/aggregateRating", () => {
    const block = { "@type": "Product", name: "Widget" };
    const findings = validateRichResults(block, 0);
    const errors = findings.filter((f) => f.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/at least one of offers, review, aggregateRating/);
  });

  it("Product with offers: requires price + priceCurrency", () => {
    const block = {
      "@type": "Product",
      name: "Widget",
      offers: { "@type": "Offer" }, // missing both price and priceCurrency
    };
    const findings = validateRichResults(block, 0);
    expect(findings.some((f) => /offers missing price/.test(f.message))).toBe(true);
    expect(findings.some((f) => /priceCurrency missing/.test(f.message))).toBe(true);
  });

  it("Product with valid offer passes", () => {
    const block = {
      "@type": "Product",
      name: "Widget",
      offers: { "@type": "Offer", price: "9.99", priceCurrency: "USD" },
    };
    const findings = validateRichResults(block, 0);
    expect(findings.filter((f) => f.severity === "error")).toHaveLength(0);
  });

  it("BreadcrumbList: flags missing position on ListItem", () => {
    const block = {
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", name: "Home", item: "https://x.test/" }, // no position
      ],
    };
    const findings = validateRichResults(block, 0);
    expect(findings.some((f) => /position must be a number/.test(f.message))).toBe(true);
  });

  it("FAQPage: requires Question.acceptedAnswer.text", () => {
    const block = {
      "@type": "FAQPage",
      mainEntity: [{ "@type": "Question", name: "Why?", acceptedAnswer: { "@type": "Answer" } }],
    };
    const findings = validateRichResults(block, 0);
    expect(findings.some((f) => /acceptedAnswer\.text missing/.test(f.message))).toBe(true);
  });

  it("Recipe: requires image + ingredients + instructions", () => {
    const block = { "@type": "Recipe", name: "Pie" };
    const findings = validateRichResults(block, 0);
    expect(findings.some((f) => /Recipe\.image missing/.test(f.message))).toBe(true);
    expect(findings.some((f) => /Recipe\.recipeIngredient missing/.test(f.message))).toBe(true);
    expect(findings.some((f) => /Recipe\.recipeInstructions missing/.test(f.message))).toBe(true);
  });

  it("VideoObject: requires name, description, thumbnailUrl, uploadDate", () => {
    const block = { "@type": "VideoObject", name: "Demo" };
    const findings = validateRichResults(block, 0);
    expect(findings).toHaveLength(3); // description, thumbnailUrl, uploadDate
    expect(findings.every((f) => f.severity === "error")).toBe(true);
  });

  it("Event: requires name, startDate, location", () => {
    const block = { "@type": "Event" };
    const findings = validateRichResults(block, 0);
    expect(findings).toHaveLength(3);
  });

  it("JobPosting: requires title, description, datePosted, hiringOrganization, jobLocation", () => {
    const block = { "@type": "JobPosting", title: "Engineer" };
    const findings = validateRichResults(block, 0);
    expect(findings.some((f) => /description missing/.test(f.message))).toBe(true);
    expect(findings.some((f) => /datePosted missing/.test(f.message))).toBe(true);
  });

  it("recurses into @graph wrapping", () => {
    const block = {
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "Product", name: "Widget" },
        { "@type": "Article", headline: "short", publisher: { name: "X" } },
      ],
    };
    const findings = validateRichResults(block, 0);
    expect(findings.length).toBeGreaterThanOrEqual(2);
  });
});
