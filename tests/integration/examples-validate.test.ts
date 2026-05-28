import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ManifestSchema } from "../../src/schemas.js";

const HERE = resolve(fileURLToPath(import.meta.url), "..");
const REPO = resolve(HERE, "..", "..");
const EXAMPLES = resolve(REPO, "examples");

/**
 * Every bundled example manifest must parse under the v1 schema. If this test
 * starts failing, an example has drifted from the public contract; fix the
 * example, not the schema.
 */
const examples = ["static-site.verify.json", "spa-with-auth.verify.json", "ecommerce.verify.json"];

describe("bundled example manifests", () => {
  for (const file of examples) {
    it(`${file} parses cleanly against the v1 schema`, async () => {
      const raw = JSON.parse(await readFile(resolve(EXAMPLES, file), "utf8")) as unknown;
      const parsed = ManifestSchema.safeParse(raw);
      if (!parsed.success) {
        // Surface zod issues so a failing test points operators at the field.
        throw new Error(
          `example manifest ${file} failed schema validation:\n${JSON.stringify(parsed.error.issues, null, 2)}`,
        );
      }
      expect(parsed.success).toBe(true);
    });
  }
});
