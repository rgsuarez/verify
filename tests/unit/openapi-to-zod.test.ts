import { describe, expect, it } from "vitest";

import { openApiSchemaToZod } from "../../src/util/openapi-to-zod.js";

describe("openApiSchemaToZod", () => {
  it("returns z.unknown() for null/undefined schemas", () => {
    expect(openApiSchemaToZod(undefined).safeParse("anything").success).toBe(true);
    expect(openApiSchemaToZod(null).safeParse(123).success).toBe(true);
  });

  it("maps primitive types", () => {
    expect(openApiSchemaToZod({ type: "string" }).safeParse("x").success).toBe(true);
    expect(openApiSchemaToZod({ type: "string" }).safeParse(1).success).toBe(false);
    expect(openApiSchemaToZod({ type: "integer" }).safeParse(3).success).toBe(true);
    expect(openApiSchemaToZod({ type: "integer" }).safeParse(3.5).success).toBe(false);
    expect(openApiSchemaToZod({ type: "number" }).safeParse(3.5).success).toBe(true);
    expect(openApiSchemaToZod({ type: "boolean" }).safeParse(true).success).toBe(true);
  });

  it("enforces required object properties and rejects missing ones", () => {
    const schema = {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        name: { type: "string" },
      },
    };
    const z = openApiSchemaToZod(schema);
    expect(z.safeParse({ id: "a", name: "b" }).success).toBe(true);
    expect(z.safeParse({ id: "a" }).success).toBe(true); // name optional
    expect(z.safeParse({ name: "b" }).success).toBe(false); // missing required id
  });

  it("validates arrays of objects", () => {
    const schema = {
      type: "array",
      items: {
        type: "object",
        required: ["sku"],
        properties: { sku: { type: "string" } },
      },
    };
    const z = openApiSchemaToZod(schema);
    expect(z.safeParse([{ sku: "x" }, { sku: "y" }]).success).toBe(true);
    expect(z.safeParse([{ sku: "x" }, {}]).success).toBe(false);
    expect(z.safeParse("not an array").success).toBe(false);
  });

  it("handles nullable via OpenAPI 3.0 (nullable: true) and 3.1 (type array)", () => {
    const oas30 = openApiSchemaToZod({ type: "string", nullable: true });
    expect(oas30.safeParse(null).success).toBe(true);
    expect(oas30.safeParse("x").success).toBe(true);

    const oas31 = openApiSchemaToZod({ type: ["string", "null"] });
    expect(oas31.safeParse(null).success).toBe(true);
    expect(oas31.safeParse("x").success).toBe(true);
    expect(oas31.safeParse(1).success).toBe(false);
  });

  it("accepts string enums", () => {
    const z = openApiSchemaToZod({ type: "string", enum: ["active", "inactive"] });
    expect(z.safeParse("active").success).toBe(true);
    expect(z.safeParse("other").success).toBe(false);
  });

  it("supports oneOf/anyOf union types", () => {
    const z = openApiSchemaToZod({
      oneOf: [{ type: "string" }, { type: "integer" }],
    });
    expect(z.safeParse("x").success).toBe(true);
    expect(z.safeParse(7).success).toBe(true);
    expect(z.safeParse(true).success).toBe(false);
  });

  it("merges allOf object schemas", () => {
    const z = openApiSchemaToZod({
      allOf: [
        { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
        { type: "object", properties: { b: { type: "integer" } }, required: ["b"] },
      ],
    });
    expect(z.safeParse({ a: "x", b: 1 }).success).toBe(true);
    expect(z.safeParse({ a: "x" }).success).toBe(false);
  });

  it("rejects additional properties when additionalProperties=false", () => {
    const z = openApiSchemaToZod({
      type: "object",
      additionalProperties: false,
      properties: { id: { type: "string" } },
    });
    expect(z.safeParse({ id: "x" }).success).toBe(true);
    expect(z.safeParse({ id: "x", extra: 1 }).success).toBe(false);
  });

  it("falls back to unknown for unsupported constructs rather than throwing", () => {
    // No type, no properties — implausible schema
    expect(openApiSchemaToZod({}).safeParse("anything").success).toBe(true);
  });
});
