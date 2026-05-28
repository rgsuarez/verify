import { z, type ZodTypeAny } from "zod";

/**
 * Minimal OpenAPI 3.0 / 3.1 schema subset. swagger-parser resolves $refs at
 * load time, so this adapter only ever sees inlined schemas. Anything in the
 * spec that isn't represented here (oneOf / allOf / anyOf discriminators,
 * recursive anchors, format-specific validators) falls back to z.unknown() —
 * the probe still runs, response is still surfaced, it just isn't shape-
 * validated. That's the correct default: better a weak pass than a hard
 * crash on an edge-case spec.
 */
export interface OpenApiSchema {
  type?: string | string[];
  properties?: Record<string, OpenApiSchema>;
  required?: string[];
  items?: OpenApiSchema;
  enum?: unknown[];
  nullable?: boolean;
  oneOf?: OpenApiSchema[];
  anyOf?: OpenApiSchema[];
  allOf?: OpenApiSchema[];
  additionalProperties?: boolean | OpenApiSchema;
  format?: string;
  const?: unknown;
}

export function openApiSchemaToZod(schema: OpenApiSchema | undefined | null): ZodTypeAny {
  if (schema === undefined || schema === null) return z.unknown();

  if (schema.const !== undefined) return z.literal(schema.const as string | number | boolean);

  if (schema.enum !== undefined && schema.enum.length > 0) {
    const all = schema.enum.every((v) => typeof v === "string");
    if (all) return z.enum(schema.enum as [string, ...string[]]);
    const variants = schema.enum.map((v) => z.literal(v as string | number | boolean));
    if (variants.length === 1) return variants[0]!;
    return z.union(variants as unknown as [ZodTypeAny, ZodTypeAny, ...ZodTypeAny[]]);
  }

  if (schema.oneOf !== undefined || schema.anyOf !== undefined) {
    const variants = (schema.oneOf ?? schema.anyOf)!.map(openApiSchemaToZod);
    if (variants.length === 0) return z.unknown();
    if (variants.length === 1) return variants[0]!;
    return z.union(variants as [ZodTypeAny, ZodTypeAny, ...ZodTypeAny[]]);
  }

  if (schema.allOf !== undefined && schema.allOf.length > 0) {
    return schema.allOf.reduce<ZodTypeAny>((acc, sub) => {
      const subZ = openApiSchemaToZod(sub);
      if (acc instanceof z.ZodObject && subZ instanceof z.ZodObject) {
        return acc.merge(subZ);
      }
      return acc;
    }, openApiSchemaToZod(schema.allOf[0]));
  }

  const rawType = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type];
  const nullable = schema.nullable === true || rawType.includes("null");
  const types = rawType.filter((t) => t !== "null");
  const primaryType = types[0];

  let inner: ZodTypeAny;
  switch (primaryType) {
    case "string":
      inner = z.string();
      break;
    case "integer":
      inner = z.number().int();
      break;
    case "number":
      inner = z.number();
      break;
    case "boolean":
      inner = z.boolean();
      break;
    case "array":
      inner = z.array(openApiSchemaToZod(schema.items));
      break;
    case "object":
      inner = objectSchemaToZod(schema);
      break;
    default:
      if (schema.properties !== undefined) {
        inner = objectSchemaToZod(schema);
      } else {
        inner = z.unknown();
      }
  }

  return nullable ? inner.nullable() : inner;
}

function objectSchemaToZod(schema: OpenApiSchema): ZodTypeAny {
  const shape: Record<string, ZodTypeAny> = {};
  const required = new Set(schema.required ?? []);
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    const zp = openApiSchemaToZod(prop);
    shape[key] = required.has(key) ? zp : zp.optional();
  }

  if (schema.additionalProperties === false) {
    return z.object(shape).strict();
  }
  if (typeof schema.additionalProperties === "object" && schema.additionalProperties !== null) {
    return z.object(shape).catchall(openApiSchemaToZod(schema.additionalProperties));
  }
  return z.object(shape).passthrough();
}
