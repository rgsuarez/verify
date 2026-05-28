import { createHash } from "node:crypto";

import type { CheckResult, Report } from "../schemas.js";

export interface DiagnosisInput {
  /** Project identifier the report belongs to. */
  projectId: string;
  /** Environment (prod, staging, etc.) */
  env: string;
  /** The specific FAILing check the diagnosis is for. */
  check: CheckResult;
  /** Full current report — used to pull neighboring check state for cross-check context. */
  report: Report;
  /** Prior report if available — lets Claude see what USED to work. */
  priorReport: Report | null;
  /** Detected framework stack identifier (e.g., next-app-router-15, astro-4, react-vite-6, generic). */
  stack: string;
  /** First 20k chars of rendered DOM HTML, if available for one of the failing routes. */
  domSnippet?: string;
  /** Relative path (inside the run dir) to the Playwright trace .zip for this check. */
  tracePath?: string;
}

export interface Diagnosis {
  /** One-sentence summary of the most likely root cause. */
  root_cause: string;
  /** File paths (repo-relative) Claude thinks are involved. Best-effort. */
  likely_file_paths: string[];
  /** Concrete, copy-pastable fix or next step. */
  suggested_fix: string;
  /** Claude's self-rated confidence — guides how authoritatively the briefing renders it. */
  confidence: "low" | "medium" | "high";
  /** Free-form notes (e.g., "could also be X if Y"). */
  notes?: string;
  /** Model ID Claude self-reported. Stamped by the runner, not by Claude. */
  model_version?: string;
  /** Timestamp the diagnosis was generated. Stamped by the runner. */
  generated_at?: string;
  /**
   * USD spend on the Anthropic API call that generated this diagnosis.
   * Sourced from the Claude Code CLI envelope's total_cost_usd field.
   * Stripped from cached entries — present only on fresh diagnoses.
   */
  cost_usd?: number;
}

/**
 * Deterministic identity for cache keying. Same failure (check + first issue
 * route + viewport + message) → same fingerprint → cache hit → zero new
 * Claude spawn. Changing messaging invalidates the cache (intentional).
 */
export function diagnosisFingerprint(projectId: string, env: string, check: CheckResult): string {
  const firstIssue = check.issues[0];
  const parts = [
    projectId,
    env,
    check.id,
    firstIssue?.route ?? "(no-route)",
    firstIssue?.viewport ?? "(no-viewport)",
    firstIssue?.message ?? "(no-message)",
  ];
  const hash = createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
  return `${projectId}-${env}-${check.id}-${hash}`;
}

/**
 * Build the prompt Claude receives. Structured context in, structured JSON
 * out. We ask Claude to respond with a single JSON object inside a fenced
 * code block — the stream-json parser extracts it.
 *
 * Pure function. No I/O. Tests exercise the output shape.
 */
export function buildPrompt(input: DiagnosisInput): string {
  const { projectId, env, check, priorReport, stack, domSnippet, tracePath } = input;
  const wasPreviouslyPassing = priorReport?.checks.find((c) => c.id === check.id && c.status === "PASS") !== undefined;
  const neighbourFailures = input.report.checks
    .filter((c) => c.id !== check.id && c.status === "FAIL")
    .map((c) => c.id);

  const issueSample = check.issues.slice(0, 5).map((i, idx) => {
    const parts = [`Issue ${idx + 1}:`];
    parts.push(`  route: ${i.route}`);
    if (i.viewport !== undefined) parts.push(`  viewport: ${i.viewport}`);
    if (i.browser !== undefined) parts.push(`  browser: ${i.browser}`);
    if (i.stage !== undefined) parts.push(`  stage: ${i.stage}`);
    if (i.name !== undefined) parts.push(`  name: ${i.name}`);
    parts.push(`  severity: ${i.severity}`);
    parts.push(`  message: ${i.message}`);
    if (i.location !== undefined) parts.push(`  location: ${i.location}`);
    if (i.stack !== undefined && i.stack.length > 0) {
      // Top 5 frames are usually enough for root-cause inference. Source-mapped
      // frames carry the original file path; raw frames carry the minified URL.
      const topFrames = i.stack.slice(0, 5).map((f) => {
        const fnPart = f.function !== undefined ? ` ${f.function}` : "";
        const colPart = f.column !== undefined ? `:${f.column}` : "";
        const srcMarker = f.source_mapped === true ? " [source-mapped]" : "";
        return `    at${fnPart} (${f.file}:${f.line}${colPart})${srcMarker}`;
      });
      parts.push("  stack:");
      parts.push(...topFrames);
    }
    return parts.join("\n");
  });

  // v0.14.0+ — check-specific guidance addenda. Each opt-in by check id.
  // Without these the generic prompt routinely makes overly-broad suggestions
  // for failure classes that have near-mechanical fixes.
  let checkSpecific = "";
  if (check.id === "console-errors") {
    checkSpecific = buildConsoleErrorsAddendum();
  } else if (check.id === "cors-preflight") {
    checkSpecific = buildCorsPreflightAddendum(check);
  } else if (check.id === "signing-ceremony-happy-path") {
    checkSpecific = buildSigningCeremonyAddendum(check);
  }

  return [
    "You are a senior staff engineer helping diagnose a QA failure surfaced by the `verify` post-deployment runner.",
    "",
    "## Failure context",
    `- project: ${projectId}`,
    `- env: ${env}`,
    `- stack: ${stack}`,
    `- check id: ${check.id}`,
    `- check tier: ${check.tier ?? "P2"}`,
    `- total issues for this check: ${check.issues.length}`,
    `- was this check passing in the prior run? ${wasPreviouslyPassing ? "yes — this is a regression" : "no or unknown"}`,
    neighbourFailures.length > 0 ? `- other failing checks in this run: ${neighbourFailures.join(", ")}` : "",
    tracePath !== undefined ? `- Playwright trace captured at: ${tracePath}` : "",
    "",
    "## Issue samples (up to 5)",
    "",
    ...issueSample,
    "",
    domSnippet !== undefined ? "## DOM snippet (first 20k chars of rendered HTML)" : "",
    domSnippet !== undefined ? "```html" : "",
    domSnippet !== undefined ? domSnippet.slice(0, 20_000) : "",
    domSnippet !== undefined ? "```" : "",
    "",
    checkSpecific,
    "",
    "## Your task",
    "",
    "Respond with ONE fenced JSON code block (```json ... ```) containing this exact shape:",
    "",
    "```json",
    "{",
    '  "root_cause": "one-sentence statement of the most likely cause",',
    '  "likely_file_paths": ["repo-relative paths you think are involved (best-effort — leave empty if unknown)"],',
    '  "suggested_fix": "concrete, copy-pastable next step or code change",',
    '  "confidence": "low | medium | high",',
    '  "notes": "optional free-form observations, alternate hypotheses, etc."',
    "}",
    "```",
    "",
    "Guidance:",
    "- Be terse — this ships directly into the briefing that an engineer reads first.",
    "- If you genuinely don't know, say so and set confidence=low.",
    '- Prefer concrete suggested_fix over prose (e.g., code snippet > "consider updating the layout").',
    "- The `verify` runner is authoritative about what failed; your job is WHY and what to do about it.",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/**
 * Extract the first JSON object from a markdown-fenced block or raw string.
 * Tolerant: looks for ```json ... ``` first, then the first balanced { ... }.
 * Returns null if nothing parseable is present.
 */
export function parseDiagnosisOutput(raw: string): Diagnosis | null {
  const fence = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/m.exec(raw);
  const candidate = fence?.[1] ?? extractFirstJsonObject(raw);
  if (candidate === null) return null;
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    // Guard against empty/whitespace-only strings — DiagnosisSchema requires
    // min(1) on root_cause + suggested_fix, so passing them through would
    // crash the run at ReportSchema.safeParse. Fall back to sentinels.
    const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
    const d: Diagnosis = {
      root_cause: nonEmpty(parsed.root_cause) ? parsed.root_cause : "(model returned no root_cause)",
      likely_file_paths: Array.isArray(parsed.likely_file_paths)
        ? (parsed.likely_file_paths as unknown[]).filter((p): p is string => typeof p === "string")
        : [],
      suggested_fix: nonEmpty(parsed.suggested_fix) ? parsed.suggested_fix : "(no fix suggested)",
      confidence:
        parsed.confidence === "high" || parsed.confidence === "medium" || parsed.confidence === "low"
          ? parsed.confidence
          : "low",
      ...(nonEmpty(parsed.notes) ? { notes: parsed.notes } : {}),
    };
    return d;
  } catch {
    return null;
  }
}

/**
 * v0.14.0 — check-specific guidance for the console-errors diagnosis prompt.
 * Appended verbatim to the generic template when check.id === "console-errors".
 *
 * Why a check-specific addendum:
 *   • React mount-time TypeErrors have a near-mechanical fix pattern
 *     (optional chaining + null-guard). Without this hint, the generic
 *     prompt produces overly broad refactors when a one-character `?.` is
 *     the right answer.
 *   • Hydration errors, max-update-depth loops, and ref.current crashes
 *     each have a distinct root-cause class — Claude diagnoses them
 *     accurately when given the framework hints up front.
 *   • likely_file_paths quality jumps when we explicitly tell Claude to
 *     prefer source-mapped frames under src/ and avoid node_modules/.
 */
function buildConsoleErrorsAddendum(): string {
  return [
    "## Check-specific guidance: console-errors (v0.14.0)",
    "",
    "This check captures uncaught JavaScript exceptions during page mount and interaction.",
    "Each issue carries a `stage` field:",
    "  - mount       = pre-first-interaction (white-screen class — site loaded but the React tree threw before any user input)",
    "  - interaction = during scripted click/fill/submit",
    "  - warning     = recoverable / console.warn",
    "",
    "Common React mount-error patterns and the fix to suggest:",
    "  - 'Cannot read properties of undefined (reading X)' / 'Cannot read properties of null'",
    "      → Suggest optional chaining (?.) and/or nullish coalescing (??) at the cited line.",
    "      → If X is 'slice', 'map', 'filter', 'forEach', 'length' — also audit the upstream",
    "        data shape (often: API/GSI returned an unexpected row type, or default state",
    "        is not an empty array). Cite the file and line; one-character fixes are common.",
    "  - 'Hydration failed' / 'Text content does not match server-rendered HTML'",
    "      → Audit localStorage/window references in the component's render path; suggest",
    "        moving the read into useEffect, or wrapping in an SSR-safe guard.",
    "  - 'Maximum update depth exceeded'",
    "      → Audit the dependency array on the suspect useEffect/useMemo/useCallback.",
    "  - 'Cannot read properties of undefined (reading current)'",
    "      → Ref nullable guard: if the ref is null on first render, the access throws.",
    "  - 'Loading chunk N failed' / dynamic import errors",
    "      → Stale CDN cache after deploy. Suggest cache-bust verification + bundle hash check.",
    "",
    "likely_file_paths guidance:",
    "  - Take the top THREE source-mapped frames' files (those marked [source-mapped]).",
    "  - Prefer files under src/ over node_modules/.",
    "  - If no source-mapped frames are present, the consumer's bundle didn't serve",
    "    .map files — say so in `notes` and recommend they enable production source maps.",
  ].join("\n");
}

/**
 * v0.14.1 — check-specific guidance for the cors-preflight diagnosis prompt.
 * Reads the pre-classified `suspected_root_cause` from `check.details` and
 * tells Claude to write the diagnosis using that classification verbatim.
 *
 * The check itself does the discrimination (e.g., 405 + Allow:GET,POST → the
 * eleet-esign HttpMethod.ANY footgun) because it's deterministic and faster
 * than re-deriving from raw signals. Claude's job is to write the fix recipe
 * for the named root cause class, not to re-classify.
 */
function buildCorsPreflightAddendum(check: CheckResult): string {
  const details = check.details ?? {};
  const cause =
    typeof details["suspected_root_cause"] === "string" ? (details["suspected_root_cause"] as string) : null;
  const signals = JSON.stringify(details["observed_signals"] ?? [], null, 2);
  return [
    "## Check-specific guidance: cors-preflight (v0.14.1)",
    "",
    "This check sends raw OPTIONS preflight requests to API endpoints and",
    "classifies the response into one of these `suspected_root_cause` values:",
    "",
    "  - http_method_any_captures_options — 405 with `Allow:` listing enumerated",
    "    non-OPTIONS methods. The eleet-esign footgun: AWS API Gateway HTTP API",
    "    routes registered as `HttpMethod.ANY` capture OPTIONS preflights and",
    "    forward them to a Lambda that doesn't handle OPTIONS. Fix: enumerate",
    "    methods explicitly (HttpMethod.GET, HttpMethod.POST, ...) instead of",
    "    HttpMethod.ANY in the CDK stack. Likely files: lib/*api-stack*.ts,",
    "    routes/*.ts, or whichever file declares `addRoutes` / `addMethod`.",
    "  - origin_not_in_allowlist — preflight returned 200/204 but Access-Control-",
    "    Allow-Origin doesn't match the request origin. Fix: add the web origin",
    "    to the server's CORS allowlist. Likely files: cors middleware config,",
    "    env-vars file, *cors*.ts.",
    "  - acao_missing — preflight 200/204 but no ACAO header. Fix: enable CORS",
    "    middleware. Likely files: app bootstrap, middleware config.",
    "  - acam_missing_method — ACAO correct but ACAM missing the requested method.",
    "    Fix: add method to allowed list.",
    "  - acah_missing_header — ACAO correct but ACAH missing the requested header.",
    "    Fix: add header to allowed list.",
    "  - gateway_unreachable — TCP/DNS failure. Fix: check API URL + DNS + network.",
    "  - preflight_status_unexpected — non-405 unexpected status. Generic; inspect",
    "    server logs.",
    "",
    cause !== null
      ? `**The check has already classified this failure as \`${cause}\`.** Use this classification verbatim — do not re-derive.`
      : "**The check did not pre-classify this failure.** Inspect the observed_signals and pick the closest match.",
    "",
    "Observed signals:",
    "```json",
    signals,
    "```",
    "",
    "likely_file_paths guidance: glob the consumer cwd for `*api-stack*.ts`,",
    "`*routes*.ts`, `*middleware*.ts`, `*cors*.ts`. Prefer files under `lib/`",
    "or `src/`. For HttpMethod.ANY footguns, the fix is in the CDK stack file",
    "(typically `lib/<service>-api-stack.ts`).",
  ].join("\n");
}

/**
 * v0.15.0 — check-specific guidance for the signing-ceremony-happy-path
 * diagnosis prompt. Reads the pre-classified `suspected_root_cause` from
 * `check.details` and tells Claude to write the diagnosis using one of
 * the canonical templates.
 *
 * The two flagship root causes (from the eleet-esign 2026-04-24 incident
 * and its sibling skeleton-stuck class) get explicit fix recipes baked
 * into the prompt so Claude doesn't drift.
 */
function buildSigningCeremonyAddendum(check: CheckResult): string {
  const details = check.details ?? {};
  const cause =
    typeof details["suspected_root_cause"] === "string" ? (details["suspected_root_cause"] as string) : null;
  const signals = JSON.stringify(details["observed_signals"] ?? {}, null, 2);
  return [
    "## Check-specific guidance: signing-ceremony-happy-path (v0.15.0)",
    "",
    "This check drives a real e-sign ceremony end-to-end. It allocates a stub",
    "ceremony via the Producer API, opens the signer URL in Playwright, drives",
    "the UI to 'signed', and asserts BOTH the success step renders AND the",
    "network ordering invariant: POST /v1/public/signer/{token}/fields MUST",
    "precede POST /v1/public/signer/{token}/sign.",
    "",
    "Failure classifications (`suspected_root_cause`):",
    "",
    "  - web_layer_missing_savefields_call_before_commitsignature",
    "      → The Sign step's onSign() handler called POST /sign without first",
    "        calling POST /fields to save the SIGNATURE field value. The",
    "        backend rejects with 400 'structural violation: required field is",
    "        not yet saved'. **This is the eleet-esign 2026-04-24 incident.**",
    "      → Likely files: web/src/components/SigningCeremony.tsx (or",
    "        equivalent ceremony driver), web/src/lib/signing-api.ts.",
    "      → Suggested fix: 'In the Sign step's click handler, POST",
    "        /v1/public/signer/{token}/fields with every required",
    "        SIGNATURE/INITIALS field BEFORE calling POST /sign. Wait for the",
    "        2xx response on /fields before proceeding.'",
    "",
    "  - skeleton_loading_ui_not_hidden_after_hydration",
    "      → The skeleton/loading UI never hides. The page renders 'Loading",
    "        your signing ceremony' indefinitely. Either React hydration",
    "        failed silently, or the gating state is stuck.",
    "      → Likely files: web/src/pages/sign/*.astro, web/src/components/",
    "        SigningCeremony.tsx (loading-state machine).",
    "      → Suggested fix: 'Audit the loading-state machine — the loading",
    "        flag is never set false. Common causes: a useEffect dependency",
    "        array reset; a fetch() that throws and unsets the flag in the",
    "        wrong branch; an Astro island that didn't hydrate.'",
    "",
    "  - sign_endpoint_returned_unexpected_status",
    "      → POST /sign returned a non-200 that isn't the structural-violation",
    "        signature. Inspect signal_response_body_excerpt.",
    "",
    "  - success_selector_timeout",
    "      → No skeleton, no obvious sign error, but the success_selector never",
    "        appeared. The drive sequence may not match the actual UI.",
    "      → Suggest: review the selector chain in the check (Get started →",
    "        consent → continue → legal name → Sign document) against the",
    "        consumer's actual UI. Update success_selector in the manifest if",
    "        the success step uses different markup.",
    "",
    "  - producer_api_unreachable",
    "      → The Producer API rejected the createCeremony request. AWS",
    "        credentials wrong, IAM policy missing, base URL wrong, or the",
    "        backend itself is down.",
    "",
    "  - playwright_navigation_failed",
    "      → Browser couldn't reach signUrl. Network or signer-URL",
    "        construction issue.",
    "",
    "  - ceremony_cleanup_failed",
    "      → POST /cancel failed in the cleanup phase. Non-blocking for the",
    "        test result but flag operationally — the ceremonies table may",
    "        accumulate verify-smoke entries.",
    "",
    cause !== null
      ? `**The check has classified this failure as \`${cause}\`.** Use this classification verbatim — do not re-derive.`
      : "**The check did not pre-classify this failure.** Inspect the observed_signals.",
    "",
    "Observed signals:",
    "```json",
    signals,
    "```",
  ].join("\n");
}

function extractFirstJsonObject(s: string): string | null {
  const start = s.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < s.length; i += 1) {
    if (s[i] === "{") depth += 1;
    else if (s[i] === "}") {
      depth -= 1;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}
