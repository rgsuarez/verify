// Manifest secret resolution via `${ENV_VAR}` interpolation.
//
// Zero-dependency, process.env-only mechanism. No dotenv coupling: consumers
// source their environment via inline shell vars, `set -a; source x.env;
// set +a`, or their own wrapper (e.g., `dotenv-cli`). The runner reads only
// what's already on process.env.
//
// Mechanism:
//   1. After ManifestSchema.safeParse, the orchestrator calls
//      resolveManifestSecrets(manifest) which walks every string field and
//      expands `${VAR}` placeholders against process.env.
//   2. Only `${[A-Z_][A-Z0-9_]*}` patterns are treated as placeholders;
//      anything else (lowercase, leading digit, other shells' $foo bare
//      syntax) passes through verbatim.
//   3. Escape: `$${name}` collapses to the literal `${name}` post-expand.
//   4. Missing env var → SecretResolutionError with env-var name + the
//      JSON path of the offending field (e.g., `auth.email`,
//      `expectations.stripe.live_checkout.secret_key`). The orchestrator
//      catches this at the top level and surfaces it as a runner ERROR.

const ESCAPE_TOKEN = "\x00VERIFY_ESCAPED_DOLLAR_BRACE\x00";
const PLACEHOLDER_RE = /\$\{([A-Z_][A-Z0-9_]*)\}/g;

export class SecretResolutionError extends Error {
  public readonly envVarName: string;
  public readonly manifestPath: string;

  constructor(envVarName: string, manifestPath: string) {
    super(`Missing environment variable ${envVarName} (referenced from ${manifestPath})`);
    this.name = "SecretResolutionError";
    this.envVarName = envVarName;
    this.manifestPath = manifestPath;
  }
}

/**
 * Replace `${VAR_NAME}` placeholders in a string against `env` (defaults to
 * process.env). Supports `$${name}` as an escape — it collapses to the literal
 * `${name}` after expansion (the placeholder regex does NOT fire on the
 * already-protected escape token).
 *
 * Only ASCII uppercase + digits + underscore are recognized as placeholder
 * variable names (and the first character may not be a digit). Anything else
 * — lowercase, hyphens, `$foo` without braces, `${}` with no name — passes
 * through verbatim.
 *
 * Throws SecretResolutionError on any unresolved placeholder so the failure
 * point is loud and points at both the env var name and the manifest field.
 */
export function interpolateEnvVars(value: string, manifestPath: string, env?: NodeJS.ProcessEnv): string {
  const source = env ?? process.env;
  // Replace `$${...}` with a sentinel so the placeholder regex doesn't see it.
  // We use a NUL-bracketed token because real config will never carry it.
  const escaped = value.replace(/\$\$\{/g, ESCAPE_TOKEN);
  const interpolated = escaped.replace(PLACEHOLDER_RE, (_match, varName: string) => {
    const resolved = source[varName];
    if (resolved === undefined) {
      throw new SecretResolutionError(varName, manifestPath);
    }
    return resolved;
  });
  // Unescape the protected tokens. After unescape they become the literal
  // `${...}` — the original input intended to ship them verbatim.
  return interpolated.replace(new RegExp(ESCAPE_TOKEN, "g"), "${");
}

/**
 * Walk a parsed manifest tree (the output of ManifestSchema.parse) and
 * interpolate `${ENV_VAR}` placeholders inside every string field. Returns
 * a new tree; the input is not mutated.
 *
 * Path tracking produces JSON-style paths for error messages:
 *   - object keys are appended with `.<key>`
 *   - array indices are appended with `[<i>]`
 *   - root path defaults to `manifest`
 *
 * Non-string scalars (numbers, booleans, null, undefined) pass through
 * unchanged. Date / RegExp / functions are not expected in parsed manifests
 * — if encountered they pass through as-is.
 */
export function resolveManifestSecrets<T>(node: T, pathPrefix: string = "manifest"): T {
  return walk(node, pathPrefix) as T;
}

function walk(node: unknown, path: string): unknown {
  if (typeof node === "string") {
    return interpolateEnvVars(node, path);
  }
  if (Array.isArray(node)) {
    return node.map((item, idx) => walk(item, `${path}[${idx}]`));
  }
  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      out[key] = walk(value, `${path}.${key}`);
    }
    return out;
  }
  return node;
}
