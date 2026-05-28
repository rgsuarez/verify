import { describe, expect, it } from "vitest";

import { SCHEMA_ORG_TYPE_INDEX, validateJsonLdBlock } from "../../src/checks/json-ld-types.js";

describe("schema.org type index", () => {
  it("includes the common types verify consumers ship", () => {
    for (const t of ["Organization", "LocalBusiness", "Article", "Product", "BreadcrumbList", "FAQPage", "WebSite"]) {
      expect(SCHEMA_ORG_TYPE_INDEX[t]).toBeDefined();
    }
  });
});

describe("validateJsonLdBlock", () => {
  it("PASS: well-formed Organization", () => {
    const block = {
      "@context": "https://schema.org",
      "@type": "Organization",
      name: "Eleet AI",
      url: "https://eleet.ai",
    };
    expect(validateJsonLdBlock(block, 0)).toEqual([]);
  });

  it("FAIL: missing @context", () => {
    const findings = validateJsonLdBlock({ "@type": "Organization", name: "x" }, 0);
    expect(findings.some((f) => f.message.includes("missing or non-schema.org @context"))).toBe(true);
  });

  it("accepts http://schema.org as well as https://", () => {
    const block = { "@context": "http://schema.org", "@type": "Organization", name: "x" };
    expect(validateJsonLdBlock(block, 0)).toEqual([]);
  });

  it("accepts @context as array (json-ld 1.1 form)", () => {
    const block = {
      "@context": ["https://schema.org", { lang: "en" }],
      "@type": "Organization",
      name: "x",
    };
    expect(validateJsonLdBlock(block, 0)).toEqual([]);
  });

  it("FAIL: missing @type", () => {
    const findings = validateJsonLdBlock({ "@context": "https://schema.org", name: "x" }, 0);
    expect(findings.some((f) => f.message.includes("missing @type"))).toBe(true);
  });

  it("FAIL: known type missing required field (LocalBusiness needs address)", () => {
    const block = { "@context": "https://schema.org", "@type": "LocalBusiness", name: "Acme" };
    const findings = validateJsonLdBlock(block, 0);
    expect(findings.some((f) => f.message.includes("missing required field 'address'"))).toBe(true);
  });

  it("FAIL: empty-string required field counts as missing", () => {
    const block = {
      "@context": "https://schema.org",
      "@type": "Organization",
      name: "   ",
    };
    const findings = validateJsonLdBlock(block, 0);
    expect(findings.some((f) => f.message.includes("missing required field 'name'"))).toBe(true);
  });

  it("PASS: unknown @type doesn't cause an error (just no validation)", () => {
    const block = { "@context": "https://schema.org", "@type": "ObscureFutureType", whatever: "x" };
    expect(validateJsonLdBlock(block, 0)).toEqual([]);
  });

  it("recurses into @graph wrapper", () => {
    const block = {
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "Organization", name: "x" }, // missing @context
        { "@context": "https://schema.org", "@type": "LocalBusiness", name: "y" }, // missing address
      ],
    };
    const findings = validateJsonLdBlock(block, 0);
    expect(findings.length).toBeGreaterThanOrEqual(2);
  });

  it("Article requires headline + datePublished + author", () => {
    const block = {
      "@context": "https://schema.org",
      "@type": "Article",
      headline: "x",
      // missing datePublished, author
    };
    const findings = validateJsonLdBlock(block, 0);
    const messages = findings.map((f) => f.message);
    expect(messages.some((m) => m.includes("'datePublished'"))).toBe(true);
    expect(messages.some((m) => m.includes("'author'"))).toBe(true);
  });
});
