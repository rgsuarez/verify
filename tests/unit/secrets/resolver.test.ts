import { describe, expect, it } from "vitest";

import {
  SecretResolutionError,
  interpolateEnvVars,
  resolveManifestSecrets,
} from "../../../src/secrets/resolver.js";

describe("interpolateEnvVars", () => {
  it("replaces a single placeholder against the supplied env", () => {
    expect(interpolateEnvVars("${HELLO}", "manifest.x", { HELLO: "world" })).toBe("world");
  });

  it("interpolates inside a larger string (bearer-token pattern)", () => {
    const out = interpolateEnvVars("Bearer ${TOKEN}", "manifest.headers.Authorization", { TOKEN: "abc.def.ghi" });
    expect(out).toBe("Bearer abc.def.ghi");
  });

  it("supports multiple placeholders in one string", () => {
    const out = interpolateEnvVars("${A}-${B}-${A}", "manifest.x", { A: "first", B: "second" });
    expect(out).toBe("first-second-first");
  });

  it("returns the input unchanged when there are no placeholders", () => {
    expect(interpolateEnvVars("plain string", "manifest.x", {})).toBe("plain string");
    expect(interpolateEnvVars("https://example.com/path?q=1", "manifest.url", {})).toBe(
      "https://example.com/path?q=1",
    );
  });

  it("idempotent — interpolating an already-resolved string is a no-op", () => {
    const once = interpolateEnvVars("Bearer ${TOKEN}", "manifest.auth", { TOKEN: "xyz" });
    const twice = interpolateEnvVars(once, "manifest.auth", { TOKEN: "xyz" });
    expect(twice).toBe(once);
    expect(twice).toBe("Bearer xyz");
  });

  it("only recognizes uppercase + digit + underscore placeholders (anchored)", () => {
    // Lowercase / mixed case → passes through verbatim
    expect(interpolateEnvVars("${lowercase}", "manifest.x", { lowercase: "v" })).toBe("${lowercase}");
    // Leading digit → invalid placeholder, passes through
    expect(interpolateEnvVars("${1ABC}", "manifest.x", { "1ABC": "v" })).toBe("${1ABC}");
    // Hyphen → invalid in env var name, passes through
    expect(interpolateEnvVars("${A-B}", "manifest.x", {})).toBe("${A-B}");
    // Bare `$VAR` (no braces) is NOT recognized
    expect(interpolateEnvVars("$VAR", "manifest.x", { VAR: "v" })).toBe("$VAR");
  });

  it("escape via doubling: $${LITERAL} → literal ${LITERAL}", () => {
    expect(interpolateEnvVars("$${LITERAL}", "manifest.x", { LITERAL: "should not interpolate" })).toBe(
      "${LITERAL}",
    );
  });

  it("escape and placeholder can coexist in the same string", () => {
    const out = interpolateEnvVars("token=${TOK} fmt=$${TEMPLATE}", "manifest.x", { TOK: "real" });
    expect(out).toBe("token=real fmt=${TEMPLATE}");
  });

  it("throws SecretResolutionError when env var is missing — error carries name + path", () => {
    let err: SecretResolutionError | null = null;
    try {
      interpolateEnvVars("${MISSING_VAR}", "manifest.auth.password", {});
    } catch (e) {
      err = e as SecretResolutionError;
    }
    expect(err).toBeInstanceOf(SecretResolutionError);
    expect(err?.envVarName).toBe("MISSING_VAR");
    expect(err?.manifestPath).toBe("manifest.auth.password");
    expect(err?.message).toContain("Missing environment variable MISSING_VAR");
    expect(err?.message).toContain("referenced from manifest.auth.password");
  });

  it("defaults to process.env when env arg is omitted", () => {
    const before = process.env["VERIFY_TEST_VAR_XYZ"];
    process.env["VERIFY_TEST_VAR_XYZ"] = "from-process-env";
    try {
      expect(interpolateEnvVars("${VERIFY_TEST_VAR_XYZ}", "manifest.x")).toBe("from-process-env");
    } finally {
      if (before === undefined) delete process.env["VERIFY_TEST_VAR_XYZ"];
      else process.env["VERIFY_TEST_VAR_XYZ"] = before;
    }
  });
});

describe("resolveManifestSecrets", () => {
  it("interpolates nested object string fields and preserves shape", () => {
    const beforeE = process.env["VERIFY_TEST_EMAIL"];
    const beforeP = process.env["VERIFY_TEST_PASSWORD"];
    process.env["VERIFY_TEST_EMAIL"] = "user@example.com";
    process.env["VERIFY_TEST_PASSWORD"] = "hunter2";
    try {
      const input = {
        version: "1",
        auth: {
          email: "${VERIFY_TEST_EMAIL}",
          password: "${VERIFY_TEST_PASSWORD}",
          login_url: "/login",
        },
      };
      const resolved = resolveManifestSecrets(input);
      expect(resolved).toEqual({
        version: "1",
        auth: {
          email: "user@example.com",
          password: "hunter2",
          login_url: "/login",
        },
      });
      // Original input not mutated
      expect(input.auth.email).toBe("${VERIFY_TEST_EMAIL}");
    } finally {
      if (beforeE === undefined) delete process.env["VERIFY_TEST_EMAIL"];
      else process.env["VERIFY_TEST_EMAIL"] = beforeE;
      if (beforeP === undefined) delete process.env["VERIFY_TEST_PASSWORD"];
      else process.env["VERIFY_TEST_PASSWORD"] = beforeP;
    }
  });

  it("walks arrays — each element gets its own indexed path", () => {
    const before = process.env["X1"];
    process.env["X1"] = "v1";
    try {
      const input = { routes: ["${X1}", "/static"] };
      const out = resolveManifestSecrets(input);
      expect(out).toEqual({ routes: ["v1", "/static"] });
    } finally {
      if (before === undefined) delete process.env["X1"];
      else process.env["X1"] = before;
    }
  });

  it("non-string scalars pass through unchanged", () => {
    const input = {
      version: "1",
      auth: { persist_session: true, attempts: 3, padding: null, missing: undefined },
    };
    const out = resolveManifestSecrets(input);
    expect(out).toEqual(input);
  });

  it("reports the JSON path of a missing var (nested object + array)", () => {
    const input = {
      version: "1",
      envs: {
        prod: {
          extra_headers: {
            Authorization: "${ABSENT_KEY}",
          },
        },
      },
    };
    expect.assertions(3);
    try {
      resolveManifestSecrets(input);
    } catch (e) {
      const err = e as SecretResolutionError;
      expect(err).toBeInstanceOf(SecretResolutionError);
      expect(err.envVarName).toBe("ABSENT_KEY");
      expect(err.manifestPath).toBe("manifest.envs.prod.extra_headers.Authorization");
    }
  });

  it("array-indexed path reporting on missing var", () => {
    const input = { routes: ["/", "${MISSING_ROUTE}"] };
    try {
      resolveManifestSecrets(input);
      throw new Error("expected throw");
    } catch (e) {
      const err = e as SecretResolutionError;
      expect(err).toBeInstanceOf(SecretResolutionError);
      expect(err.manifestPath).toBe("manifest.routes[1]");
    }
  });

  it("custom pathPrefix is honored in error messages", () => {
    try {
      resolveManifestSecrets({ field: "${MISSING}" }, "custom.root");
      throw new Error("expected throw");
    } catch (e) {
      const err = e as SecretResolutionError;
      expect(err.manifestPath).toBe("custom.root.field");
    }
  });

  it("escape via $${} survives the recursion", () => {
    const input = { template: "Hello $${USER}" };
    const out = resolveManifestSecrets(input);
    expect(out).toEqual({ template: "Hello ${USER}" });
  });
});
