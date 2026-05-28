import { z } from "zod";

export const VIEWPORTS = ["desktop", "mobile"] as const;
export const ViewportSchema = z.enum(VIEWPORTS);
export type Viewport = z.infer<typeof ViewportSchema>;

export const BrowserEngineSchema = z.enum(["chromium", "firefox", "webkit"]);
export type BrowserEngine = z.infer<typeof BrowserEngineSchema>;

// Primitive enums hoisted above all consumers (some expectation blocks reference
// TierSchema; module-load is sequential, so the declaration must precede the use).

export const CheckStatusSchema = z.enum(["PASS", "FAIL", "ERROR", "SKIP"]);
export type CheckStatus = z.infer<typeof CheckStatusSchema>;

/**
 * Aggregate status for a whole run. Coherence contract (v0.11.1+):
 *   - PASS                 — every check PASSed (or SKIPped); exit 0
 *   - PASS_WITH_WARNINGS   — some FAILed, but all tolerated via --fail-on-tier
 *                            or tier_overrides; exit 0 (consumer's gate passed)
 *   - FAIL                 — at least one blocking FAIL above the gate; exit 1
 *   - ERROR                — verify itself could not complete; exit 2
 *
 * Status and exit code agree by construction — see deriveStatus() +
 * deriveExitCode() in runner/orchestrator.ts. Consumers should read either
 * one, not both.
 */
export const RunStatusSchema = z.enum(["PASS", "PASS_WITH_WARNINGS", "FAIL", "ERROR"]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

/**
 * Business-impact severity tier declared by each check at authoring time
 * and surfaced on each failing CheckResult in the report.
 *
 * Stable ordinal ordering: P0 (most severe) → P4 (least severe).
 */
export const TierSchema = z.enum(["P0", "P1", "P2", "P3", "P4"]);
export type Tier = z.infer<typeof TierSchema>;
export const TIER_ORDER: readonly Tier[] = ["P0", "P1", "P2", "P3", "P4"];
export function tierAtLeast(candidate: Tier, gate: Tier): boolean {
  // P0 <= P1 <= P2 <= P3 <= P4 in index. candidate is "at least as severe as
  // gate" when its index is <= gate's index.
  return TIER_ORDER.indexOf(candidate) <= TIER_ORDER.indexOf(gate);
}

export const DiffStatusSchema = z.enum(["NEW", "PERSISTING", "RESOLVED", "REGRESSED"]);
export type DiffStatus = z.infer<typeof DiffStatusSchema>;

export const VIEWPORT_SIZES: Record<Viewport, { width: number; height: number; userAgent: string }> = {
  desktop: {
    width: 1280,
    height: 720,
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  },
  mobile: {
    width: 390,
    height: 844,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  },
};

const ProjectIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase alphanumeric with hyphens")
  .min(1)
  .max(64);

const RoutePathSchema = z.string().regex(/^\//, "must start with /");

const BaseUrlSchema = z
  .string()
  .url()
  .regex(/^https?:\/\/[^/]+(:[0-9]+)?$/, "origin only (scheme://host[:port]), no trailing slash, no path");

const AuthSchemaForEnv = z.lazy(() => AuthSchema);

const EnvConfigSchema = z
  .object({
    base_url: BaseUrlSchema,
    /**
     * v0.14.1 — optional API origin for this env. Used by `cors-preflight`
     * probes via `{env.api_base_url}` template substitution. Distinct from
     * `manifest.api.contracts[].base_url` (which is per-contract, not per-env).
     * Origin only — no path. Pass-through to checks; not consumed by core orchestrator.
     */
    api_base_url: BaseUrlSchema.optional(),
    extra_headers: z.record(z.string(), z.string()).optional(),
    routes: z.array(RoutePathSchema).min(1).optional(),
    auth: AuthSchemaForEnv.optional(),
  })
  .strict();

const ConsentSchema = z
  .object({
    selector: z.string().min(1),
    wait_ms: z.number().int().min(0).max(30_000).default(2000),
    required: z.boolean().default(false),
  })
  .strict();

const AxeImpactSchema = z.enum(["minor", "moderate", "serious", "critical"]);
export type AxeImpact = z.infer<typeof AxeImpactSchema>;

const AccessibilityExpectationSchema = z
  .object({
    /** WCAG tags to enable. Default ["wcag2a","wcag2aa"] — broadly adopted baseline. */
    tags: z.array(z.string()).optional(),
    /** Impact level that triggers FAIL. Below threshold → warning. Default "serious". */
    impact_threshold: AxeImpactSchema.optional(),
    /** Additional axe rule ids to explicitly disable (beyond tag filtering). */
    disabled_rules: z.array(z.string()).optional(),
  })
  .strict();

const SecurityHeadersExpectationSchema = z
  .object({
    /** Headers required on main-document response. Lowercase names. */
    required: z.array(z.string().min(1)).optional(),
    /** Headers that MUST NOT be present (e.g., deprecated X-Powered-By). */
    forbidden: z.array(z.string().min(1)).optional(),
    /** "strict" = CSP missing → FAIL. "advisory" = CSP missing → warning. Default "advisory". */
    csp_mode: z.enum(["strict", "advisory"]).optional(),
  })
  .strict();

const CorsExpectationSchema = z
  .object({
    /** Auto-enabled when api.contracts has an origin different from envs.*.base_url. Set false to SKIP. */
    enabled: z.boolean().optional(),
    /** Origin (or origins) the API server is expected to allow. Default: env's base_url. */
    allowed_origin_pattern: z.union([z.string(), z.array(z.string())]).optional(),
    /** HTTP methods that must be in Access-Control-Allow-Methods. Default ["GET","POST"]. */
    required_methods: z.array(z.string()).optional(),
    /** Request headers that must be in Access-Control-Allow-Headers. Default ["authorization","content-type"]. */
    required_headers: z.array(z.string()).optional(),
    /** Skip Probe C (in-page real-browser fetch). Default false. */
    skip_browser_probe: z.boolean().optional(),
  })
  .strict();
export type CorsExpectation = z.infer<typeof CorsExpectationSchema>;

const CacheHeadersExpectationSchema = z
  .object({
    /** Min max-age (sec) for hashed (content-addressed) assets. Default 31536000 (1y). */
    hashed_min_max_age_seconds: z.number().int().min(0).optional(),
    /** Min max-age (sec) for unhashed assets. Default 3600 (1h). */
    unhashed_min_max_age_seconds: z.number().int().min(0).optional(),
    /** Resource types to skip entirely. Default: []. */
    disabled_for_resource_types: z.array(z.enum(["script", "stylesheet", "image", "font"])).optional(),
  })
  .strict();
export type CacheHeadersExpectation = z.infer<typeof CacheHeadersExpectationSchema>;

const ThirdPartyResilienceExpectationSchema = z
  .object({
    /** Default false. Doubles page-load count per route — opt in deliberately. */
    enabled: z.boolean().optional(),
    /** CSS selector that should remain present when 3p scripts fail. Default "h1". */
    critical_selector: z.string().min(1).optional(),
    /** Cap on cross-origin scripts to test per route. Default 5. */
    max_scripts_to_test: z.number().int().min(1).max(50).optional(),
    /** Total per-route time budget (ms). Default 60000. */
    timeout_ms: z.number().int().min(1000).optional(),
    /** Regex patterns (host) for additional beacon-style hosts to exempt. */
    additional_beacon_hosts: z.array(z.string()).optional(),
  })
  .strict();
export type ThirdPartyResilienceExpectation = z.infer<typeof ThirdPartyResilienceExpectationSchema>;

const DependencyCveExpectationSchema = z
  .object({
    /** Auto-enabled when package-lock.json exists. Set false to SKIP. */
    enabled: z.boolean().optional(),
    /** Severity bar at-or-above which findings FAIL the check. Default "high". */
    max_severity: z.enum(["critical", "high", "medium", "low"]).optional(),
    /** Skip devDependencies. Default true. */
    ignore_dev: z.boolean().optional(),
    /** Path to lockfile relative to cwd. Default "package-lock.json". */
    lockfile_path: z.string().min(1).optional(),
    /** CVE / GHSA IDs to suppress (known false positives). */
    ignore_cves: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type DependencyCveExpectation = z.infer<typeof DependencyCveExpectationSchema>;

// v0.17.0 — Frontend CVE detection (retire.js).
// Complements dependency-cve (which scans package-lock.json) by scanning
// the JavaScript libraries actually loaded in the browser — including
// CDN-pinned and third-party-embedded scripts (Stripe.js, GA, Cognito,
// chat widgets) that bypass the package manager entirely.

const RetireJsExpectationSchema = z
  .object({
    /** Default true. Set false to SKIP entirely. */
    enabled: z.boolean().optional(),
    /** Severity bar at-or-above which findings FAIL. Default "high". */
    severity_threshold: z.enum(["critical", "high", "medium", "low"]).optional(),
    /**
     * Declarative ignore list — `lib@version` strings the consumer accepts
     * as known-and-tracked-elsewhere (e.g., a vendor portal pins jQuery 1.7).
     * Different from `suppressions[]` (finding-level mute with reason).
     * Both flow to `suppressed_issue_count` in the report.
     */
    ignore_libs: z.array(z.string().min(1)).optional(),
    /** Cap on scripts scanned per route. Default 50. */
    max_scripts_per_route: z.number().int().min(1).max(500).optional(),
  })
  .strict();
export type RetireJsExpectation = z.infer<typeof RetireJsExpectationSchema>;

// v0.13.0 — Stripe checkout coverage.

const StripeSuccessCriterionSchema = z
  .object({
    kind: z.enum(["selector", "url"]),
    value: z.string().min(1),
  })
  .strict();
export type StripeSuccessCriterion = z.infer<typeof StripeSuccessCriterionSchema>;

const StripePrefillSchema = z
  .object({
    email: z.string().optional(),
    postal_code: z.string().optional(),
    name: z.string().optional(),
  })
  .strict();

const StripeTestCheckoutSchema = z
  .object({
    /** Default true if Stripe.js detected. Set false to opt-out. */
    enabled: z.boolean().optional(),
    /** Route to navigate. Must be one of manifest.routes. */
    route: z.string().regex(/^\//, "must start with /"),
    success_criterion: StripeSuccessCriterionSchema,
    /** Auto-detect by default. */
    payment_form_kind: z.enum(["auto", "card_element", "payment_element", "stripe_checkout"]).optional(),
    /** Run auth-flow before navigating to route. Default false. */
    requires_auth: z.boolean().optional(),
    /** Visit this URL before route to set up cart state. */
    cart_setup_url: z.string().min(1).optional(),
    prefill: StripePrefillSchema.optional(),
    /** Test card to use. Default "success". */
    test_card: z.enum(["success", "insufficient_funds", "generic_decline", "always_3ds"]).optional(),
    /** Override submit button selector. */
    submit_selector: z.string().min(1).optional(),
    /** Per-flow timeout. Default 60_000. */
    timeout_ms: z.number().int().min(1000).optional(),
    /** Stripe test-mode publishable key. Use `${ENV_VAR}` placeholders to source from process.env at runtime. */
    publishable_key: z.string().min(1).optional(),
    /** Stripe test-mode secret key (used for API verification). Use `${ENV_VAR}` placeholders to source from process.env at runtime. */
    secret_key: z.string().min(1).optional(),
  })
  .strict();
export type StripeTestCheckoutExpectation = z.infer<typeof StripeTestCheckoutSchema>;

const StripeLiveCheckoutSchema = z
  .object({
    /** OPT-IN ONLY — explicit; no default-on. */
    enabled: z.boolean(),
    route: z.string().regex(/^\//, "must start with /"),
    success_criterion: StripeSuccessCriterionSchema,
    payment_form_kind: z.enum(["auto", "card_element", "payment_element", "stripe_checkout"]).optional(),
    requires_auth: z.boolean().optional(),
    cart_setup_url: z.string().min(1).optional(),
    prefill: StripePrefillSchema.optional(),
    submit_selector: z.string().min(1).optional(),
    /** Per-flow timeout. Default 90_000 (extra room for live latency). */
    timeout_ms: z.number().int().min(1000).optional(),
    /** Charge amount in cents. Default 100 ($1.00). */
    cost_cents: z.number().int().min(50).optional(),
    /** Hard ceiling — check ERRORs if cost_cents > this. */
    cost_cents_max: z.number().int().min(50),
    /** Optional jitter ±N cents to avoid Stripe Radar pattern detection. Default 0. */
    cost_jitter_cents: z.number().int().min(0).optional(),
    /** Min hours between successful charges per (project, env, route). Default 24. */
    rate_limit_hours: z.number().int().min(1).optional(),
    /** Stripe live-mode secret key. Use `${ENV_VAR}` placeholders to source from process.env at runtime. */
    secret_key: z.string().min(1),
    /** JSON-encoded automation card details ({number, exp_month, exp_year, cvc, postal}). Use `${ENV_VAR}` placeholders to source from process.env at runtime. */
    automation_card: z.string().min(1),
  })
  .strict();
export type StripeLiveCheckoutExpectation = z.infer<typeof StripeLiveCheckoutSchema>;

const StripeExpectationSchema = z
  .object({
    test_checkout: StripeTestCheckoutSchema.optional(),
    live_checkout: StripeLiveCheckoutSchema.optional(),
  })
  .strict();
export type StripeExpectation = z.infer<typeof StripeExpectationSchema>;

// v0.14.1 — cors-preflight expectations. The eleet-esign HttpMethod.ANY footgun.
//
// Manifest-driven OPTIONS preflight probes against API endpoints. Distinct
// from `expectations.cors` (which derives probes from `api.contracts[]` and
// uses Playwright Probe C). cors_preflight uses raw Node fetch and gives
// the consumer explicit control over (web_origin, api_url, method, headers,
// expected outcome) per probe. `web_origin` and `api_url` accept the
// templates `{env.base_url}` and `{env.api_base_url}` for env portability.

const CorsPreflightExpectSchema = z
  .object({
    /** Allowed status codes for the preflight response. Default [204, 200]. */
    status: z.array(z.number().int().min(100).max(599)).min(1).optional(),
    /** Methods (case-insensitive) that must appear in Access-Control-Allow-Methods. */
    access_control_allow_methods_contains: z.array(z.string().min(1)).optional(),
    /** Headers (case-insensitive) that must appear in Access-Control-Allow-Headers. */
    access_control_allow_headers_contains: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type CorsPreflightExpect = z.infer<typeof CorsPreflightExpectSchema>;

const CorsPreflightProbeSchema = z
  .object({
    /** Identifier surfaced in diagnostics + observed_signals. */
    name: z.string().min(1),
    /** Web origin sending the cross-origin request. Supports {env.base_url} substitution. */
    web_origin: z.string().min(1),
    /** Full API URL to preflight. Supports {env.base_url} and {env.api_base_url} substitution. */
    api_url: z.string().min(1),
    /** HTTP method that the actual (non-preflight) request would use. */
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
    /** Headers (lowercase) the actual request would send. Joined into Access-Control-Request-Headers. */
    headers: z.array(z.string().min(1)).optional(),
    /** Expected response shape. Defaults applied when omitted. */
    expect: CorsPreflightExpectSchema.optional(),
  })
  .strict();
export type CorsPreflightProbe = z.infer<typeof CorsPreflightProbeSchema>;

const CorsPreflightExpectationSchema = z
  .object({
    /** Default true; set false to SKIP. */
    enabled: z.boolean().optional(),
    /** Probes to execute. Required when expectations.cors_preflight is present. */
    probes: z.array(CorsPreflightProbeSchema).min(1),
  })
  .strict();
export type CorsPreflightExpectation = z.infer<typeof CorsPreflightExpectationSchema>;

// v0.15.0 — signing-ceremony happy-path expectations.
//
// Drives a real e-sign ceremony end-to-end against a backend that exposes
// the eleet-esign Producer API. The check allocates a stub ceremony, opens
// the signer URL in Playwright, drives the UI through to "signed", and
// asserts both the success criterion AND the network ordering invariant
// (POST /fields MUST precede POST /sign — the eleet-esign 2026-04-24
// structural-violation incident).
//
// Requires AWS credentials at runtime (defaultProvider() chain — env vars,
// shared ini, IAM role). Defaults to opt-in via `enabled: true`.

const SigningCeremonyHappyPathExpectationSchema = z
  .object({
    /** Default false; consumers explicitly opt in. */
    enabled: z.boolean().optional(),
    /** Producer API base URL (e.g., https://api.eleet.ai). Required when enabled. */
    api_base_url: BaseUrlSchema,
    /** AWS region for IAM sigv4 signing. Defaults to AWS_REGION env, then us-east-1. */
    region: z.string().min(1).optional(),
    /**
     * S3 URI for the seed document (s3://bucket/key). Consumer uploads
     * the verify-bundled seed PDF (src/fixtures/ceremony-probe.pdf) once,
     * references the URI here. Required when enabled.
     */
    document_s3_uri: z.string().regex(/^s3:\/\/[a-z0-9][a-z0-9.-]*\/.+/, "must be s3://bucket/key"),
    /**
     * Selector or text the success step should render. Default
     * `[data-testid='ceremony-success']`. Consumers whose UI uses different
     * markup can override.
     */
    success_selector: z.string().min(1).optional(),
    /** Legal name typed into the SIGNATURE input. Default "Verify Runner Smoke Test". */
    signer_legal_name: z.string().min(1).optional(),
    /** Per-check timeout (ms). Default 90_000 (full E2E flow + cleanup). */
    timeout_ms: z.number().int().min(5_000).optional(),
    /** Label for the ceremony purpose tag. Defaults to "verify-smoke". */
    purpose: z.string().min(1).optional(),
  })
  .strict();
export type SigningCeremonyHappyPathExpectation = z.infer<typeof SigningCeremonyHappyPathExpectationSchema>;

// v0.14.0 — console-errors expectations. Authenticated mount-time hardening.
//
// The check is always-on by default. The fields here let consumers tune
// allowlists, stage→tier mapping, and source-map behavior without forking the
// check. Allowlist entries require an audit-grade `reason`; this is identical
// discipline to the existing `suppressions[]` block.

export const IssueStageSchema = z.enum(["mount", "interaction", "warning"]);
export type IssueStage = z.infer<typeof IssueStageSchema>;

const ConsoleErrorAllowlistEntrySchema = z
  .object({
    /** Substring or `/regex/` (matched against the error message). */
    pattern: z.string().min(1),
    /** Audit-grade justification (>= 10 chars). Mirrors suppressions.reason discipline. */
    reason: z.string().min(10, "reason must be >= 10 chars — audit trail quality"),
    /** Optional ISO date after which the entry auto-expires. */
    expires: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .strict();
export type ConsoleErrorAllowlistEntry = z.infer<typeof ConsoleErrorAllowlistEntrySchema>;

const ConsoleErrorsTierByStageSchema = z
  .object({
    /** Pre-first-interaction errors (white-screen class). Default P0. */
    mount: TierSchema.optional(),
    /** During scripted click/fill/submit. Default P1. */
    interaction: TierSchema.optional(),
    /** console.warn or recoverable boundary catches. Default P2. */
    warning: TierSchema.optional(),
  })
  .strict();
export type ConsoleErrorsTierByStage = z.infer<typeof ConsoleErrorsTierByStageSchema>;

const ConsoleErrorsExpectationSchema = z
  .object({
    /** Default true; set false to SKIP. */
    enabled: z.boolean().optional(),
    /** Allowlist of known-harmless noise. Each entry requires a reason. */
    allowlist: z.array(ConsoleErrorAllowlistEntrySchema).optional(),
    /** Stage → tier map. Defaults: mount=P0, interaction=P1, warning=P2. */
    tier_by_stage: ConsoleErrorsTierByStageSchema.optional(),
    /** Resolve stack frames via served `.map` files. Default true. CLI: --no-sourcemap-resolve. */
    source_map_resolve: z.boolean().optional(),
    /** Cap on stack-frame depth captured per error. Default 40. */
    max_frames: z.number().int().min(1).max(200).optional(),
    /** Hook page.on('crash') for renderer-process death. Default true. */
    capture_renderer_crash: z.boolean().optional(),
  })
  .strict();
export type ConsoleErrorsExpectation = z.infer<typeof ConsoleErrorsExpectationSchema>;

const ExpectationsSchema = z
  .object({
    ga4_ids: z.array(z.string().regex(/^G-[A-Z0-9]{6,}$/)).optional(),
    google_ads_ids: z.array(z.string().regex(/^AW-[0-9]{6,}$/)).optional(),
    forbidden_text: z.array(z.string().min(1)).optional(),
    required_text: z.array(z.string().min(1)).optional(),
    canonical_hosts: z.array(z.string()).optional(),
    accessibility: AccessibilityExpectationSchema.optional(),
    security_headers: SecurityHeadersExpectationSchema.optional(),
    // v0.12.0 additions — additive only; v1 contract preserved.
    cors: CorsExpectationSchema.optional(),
    cache_headers: CacheHeadersExpectationSchema.optional(),
    third_party_resilience: ThirdPartyResilienceExpectationSchema.optional(),
    dependency_cve: DependencyCveExpectationSchema.optional(),
    // v0.13.0 — payment coverage.
    stripe: StripeExpectationSchema.optional(),
    // v0.14.0 — authenticated mount-time hardening.
    console_errors: ConsoleErrorsExpectationSchema.optional(),
    // v0.14.1 — manifest-driven OPTIONS preflight probes (eleet-esign HttpMethod.ANY footgun).
    cors_preflight: CorsPreflightExpectationSchema.optional(),
    // v0.15.0 — end-to-end signing-ceremony happy-path drive (eleet-esign incident class).
    signing_ceremony_happy_path: SigningCeremonyHappyPathExpectationSchema.optional(),
    // v0.17.0 — frontend-loaded JS library CVE scan (retire.js).
    retire_js: RetireJsExpectationSchema.optional(),
  })
  .strict();

const BundleBudgetSchema = z
  .object({
    js_bytes: z.number().int().positive().optional(),
    css_bytes: z.number().int().positive().optional(),
    per_route: z
      .record(
        z.string(),
        z
          .object({
            js_bytes: z.number().int().positive().optional(),
            css_bytes: z.number().int().positive().optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();
export type BundleBudgetConfig = z.infer<typeof BundleBudgetSchema>;

const PerformanceSchema = z
  .object({
    lcp_ms: z.number().positive().optional(),
    cls: z.number().min(0).optional(),
    tbt_ms: z.number().min(0).optional(),
    a11y_score: z.number().min(0).max(100).optional(),
    seo_score: z.number().min(0).max(100).optional(),
    performance_score: z.number().min(0).max(100).optional(),
    bundle_budget: BundleBudgetSchema.optional(),
  })
  .strict();

const AuthSchema = z
  .object({
    type: z.enum(["cognito", "form"]),
    /**
     * Login email (or username). Use `${ENV_VAR}` placeholders in the
     * manifest to source from process.env at runtime; never commit real
     * values. The orchestrator's resolveManifestSecrets pass replaces
     * placeholders BEFORE this struct reaches any check.
     */
    email: z.string().min(1),
    /**
     * Login password. Use `${ENV_VAR}` placeholders to source from process.env
     * at runtime; never commit real values.
     */
    password: z.string().min(1),
    login_url: RoutePathSchema,
    success_selector: z.string().min(1),
    protected_routes: z.array(RoutePathSchema).optional(),
    /**
     * When true, the orchestrator runs the auth flow ONCE before the
     * per-route loop, captures `storageState`, and seeds every subsequent
     * route capture with it. This makes authenticated routes (anything in
     * `protected_routes` or behind a redirect-to-login) actually reach their
     * post-login state — a precondition for any check that needs to observe
     * authenticated UI (console-errors mount-time exceptions chief among them).
     *
     * The auth-flow check SKIPs (with a note) when this is true, since its
     * job is already done by the orchestrator.
     */
    persist_session: z.boolean().optional(),
  })
  .strict();

const FormSchema = z
  .object({
    path: RoutePathSchema,
    submit_mode: z.enum(["skip", "submit", "dry"]),
    fields: z.record(z.string(), z.string()).optional(),
    expect_after_submit: z.string().nullable().optional(),
  })
  .strict();

const VisualRegressionSchema = z
  .object({
    enabled: z.boolean().default(false),
    threshold: z.number().min(0).max(1).default(0.2),
    baseline_dir: z.string().default(".verify/baselines"),
    mask_selectors: z.array(z.string()).optional(),
  })
  .strict();

const CrawlSchema = z
  .object({
    sitemap_url: z.string().url().nullable().default(null),
    max_depth: z.number().int().min(0).max(3).default(1),
    max_pages: z.number().int().min(1).max(500).default(20),
    rate_limit_rps: z.number().positive().max(20).default(2),
  })
  .strict();

const TimeoutsSchema = z
  .object({
    per_check_ms: z.number().int().positive().optional(),
    per_route_ms: z.number().int().positive().optional(),
    per_run_ms: z.number().int().positive().optional(),
  })
  .strict();

const ApiProbeSchema = z
  .object({
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
    path: z.string().regex(/^\//, "path must begin with /"),
    expect_status: z.number().int().min(100).max(599).optional(),
    body: z.union([z.record(z.string(), z.unknown()), z.string()]).optional(),
  })
  .strict();
export type ApiProbe = z.infer<typeof ApiProbeSchema>;

const ApiContractConfigSchema = z
  .object({
    /** URL or filesystem path to OpenAPI 3.x JSON/YAML. swagger-parser resolves $refs at load time. */
    spec_url: z.string().min(1),
    /** Override server base_url. If omitted, spec.servers[0].url or page origin is used. */
    base_url: BaseUrlSchema.optional(),
    /** Extra headers (e.g., Authorization) included on every probe in this contract. */
    headers: z.record(z.string(), z.string()).optional(),
    probes: z.array(ApiProbeSchema).min(1),
  })
  .strict();
export type ApiContractConfig = z.infer<typeof ApiContractConfigSchema>;

const ApiManifestSchema = z
  .object({
    contracts: z.array(ApiContractConfigSchema).min(1),
  })
  .strict();

const DiagnosisManifestSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Hard cap on fresh diagnoses spawned per run (cache hits don't count). Default 10. */
    max_per_run: z.number().int().min(1).max(100).default(10),
    /** Concurrent Claude CLI processes. Default 3. */
    concurrency: z.number().int().min(1).max(10).default(3),
    /** Cache TTL in days. Default 7. */
    cache_ttl_days: z.number().int().min(1).max(90).default(7),
    /** Override the default Claude model. Defaults to claude-opus-4-6. */
    model: z.string().optional(),
  })
  .strict();

const SuppressionSchema = z
  .object({
    check_id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    /** Optional env scope — when set, suppression only applies under the matching env name. */
    env: z.string().min(1).optional(),
    route: RoutePathSchema.optional(),
    viewport: ViewportSchema.optional(),
    pattern: z.string().min(1),
    reason: z.string().min(10, "reason must be >= 10 chars — audit trail quality"),
    expires: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .strict();

export const ManifestSchema = z
  .object({
    version: z.literal("1"),
    project_id: ProjectIdSchema,
    site: z.object({ name: z.string().optional(), description: z.string().optional() }).strict().optional(),
    envs: z
      .record(z.string(), EnvConfigSchema)
      .refine((envs) => Object.keys(envs).length >= 1, "at least one env required"),
    routes: z.array(RoutePathSchema).min(1),
    viewports: z.array(ViewportSchema).min(1).default(["desktop"]),
    /**
     * Browser engines to execute the full `(routes × viewports × checks)`
     * matrix against. Default `["chromium"]` — zero change for consumers
     * pinned to v0.7 behavior. Add `"webkit"` to catch Safari-specific
     * rendering bugs, `"firefox"` for Gecko coverage.
     */
    browsers: z.array(BrowserEngineSchema).min(1).default(["chromium"]).optional(),
    consent: ConsentSchema.optional(),
    expectations: ExpectationsSchema.optional(),
    performance: PerformanceSchema.optional(),
    auth: AuthSchema.optional(),
    forms: z.array(FormSchema).optional(),
    visual_regression: VisualRegressionSchema.optional(),
    crawl: CrawlSchema.optional(),
    timeouts: TimeoutsSchema.optional(),
    api: ApiManifestSchema.optional(),
    diagnosis: DiagnosisManifestSchema.optional(),
    suppressions: z.array(SuppressionSchema).optional(),
    /**
     * Per-check tier override. Each check declares a default tier at authoring
     * time; consumers use this to raise or lower severity for their context
     * (e.g., a retail site promoting `visual-regression` to P1). Applied when
     * stamping `CheckResult.tier` in the orchestrator.
     */
    tier_overrides: z.record(z.string(), z.enum(["P0", "P1", "P2", "P3", "P4"])).optional(),
  })
  .strict();

export type Manifest = z.infer<typeof ManifestSchema>;
export type EnvConfig = z.infer<typeof EnvConfigSchema>;
export type Suppression = z.infer<typeof SuppressionSchema>;
export type AuthConfig = z.infer<typeof AuthSchema>;
export type FormConfig = z.infer<typeof FormSchema>;

/**
 * v0.14.0 — single resolved (or raw) stack frame attached to a console-errors
 * issue. `source_mapped: true` indicates the frame was successfully resolved
 * against a served `.map` file; otherwise the original minified location is
 * preserved verbatim. Capped per-issue at `expectations.console_errors.max_frames`.
 */
export const StackFrameSchema = z
  .object({
    file: z.string().min(1),
    line: z.number().int().min(0),
    column: z.number().int().min(0).optional(),
    function: z.string().optional(),
    source_mapped: z.boolean().optional(),
  })
  .strict();
export type StackFrame = z.infer<typeof StackFrameSchema>;

export const IssueSchema = z
  .object({
    route: z.string(),
    viewport: ViewportSchema.optional(),
    /** Browser engine where the issue surfaced. Absent = chromium (back-compat). */
    browser: BrowserEngineSchema.optional(),
    message: z.string().min(1),
    location: z.string().optional(),
    severity: z.enum(["error", "warning"]).default("error"),
    snippet: z.string().optional(),
    /**
     * v0.14.0 — when the issue originated from console-errors, classifies WHEN
     * the error fired relative to scripted interaction. mount = pre-first-
     * interaction (white-screen class); interaction = during a scripted
     * click/fill/submit; warning = recoverable. Drives tier via
     * expectations.console_errors.tier_by_stage.
     */
    stage: IssueStageSchema.optional(),
    /** v0.14.0 — error constructor name (e.g., "TypeError", "RendererCrash"). */
    name: z.string().optional(),
    /** v0.14.0 — source-map-resolved frames (or raw, when resolution failed). Capped per-issue. */
    stack: z.array(StackFrameSchema).optional(),
    /** v0.14.0 — original unparsed stack string. Useful when source-map resolution misses. */
    stack_raw: z.string().optional(),
    /**
     * Per-issue diff status vs. previous run.
     *   NEW        — not present in prior run
     *   PERSISTING — present with same identity in prior run
     *   RESOLVED   — present in prior run but not current (synthesized onto
     *                the report.diff.resolved_issues array for visibility)
     *   REGRESSED  — NEW, on a check that was PASS in the prior run
     */
    diff_status: DiffStatusSchema.optional(),
  })
  .strict();
export type Issue = z.infer<typeof IssueSchema>;

const DiffSummarySchema = z
  .object({
    /** ISO timestamp of the prior run compared against. Null on first run or when prior is unreadable. */
    against_run: z.string().nullable(),
    new: z.number().int().min(0),
    persisting: z.number().int().min(0),
    resolved: z.number().int().min(0),
    regressed: z.number().int().min(0),
    resolved_issues: z.array(IssueSchema),
  })
  .strict();
export type DiffSummary = z.infer<typeof DiffSummarySchema>;

export const DiagnosisSchema = z
  .object({
    root_cause: z.string().min(1),
    likely_file_paths: z.array(z.string()),
    suggested_fix: z.string().min(1),
    confidence: z.enum(["low", "medium", "high"]),
    notes: z.string().optional(),
    model_version: z.string().optional(),
    generated_at: z.string().optional(),
    /**
     * USD spend on the Anthropic API call that generated this diagnosis.
     * Sourced from the Claude Code CLI envelope's total_cost_usd field.
     * Absent on cache hits — the cache hit didn't make a new API call,
     * so this deploy didn't spend on this diagnosis. Additive, optional. (v0.17.1+)
     */
    cost_usd: z.number().nonnegative().optional(),
  })
  .strict();
export type Diagnosis = z.infer<typeof DiagnosisSchema>;

const CheckResultSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    status: CheckStatusSchema,
    tier: TierSchema.optional(),
    issues: z.array(IssueSchema),
    suppressed_issue_count: z.number().int().min(0).optional(),
    evidence: z.record(z.string(), z.string()),
    duration_ms: z.number().int().min(0),
    details: z.record(z.string(), z.unknown()).optional(),
    /**
     * AI-assisted diagnosis of the failure. Advisory only — the check's
     * status is authoritative. Populated when manifest.diagnosis.enabled
     * is true (or --diagnose flag is passed) AND the check FAILed.
     */
    diagnosis: DiagnosisSchema.optional(),
  })
  .strict();
export type CheckResult = z.infer<typeof CheckResultSchema>;

const SummarySchema = z
  .object({
    checks_run: z.number().int().min(0),
    checks_passed: z.number().int().min(0),
    checks_failed: z.number().int().min(0),
    checks_error: z.number().int().min(0),
    checks_skipped: z.number().int().min(0),
    routes_checked: z.number().int().min(0),
    viewports_checked: z.number().int().min(0),
    /** Number of browser engines executed (>=1). Additive, optional. */
    browsers_checked: z.number().int().min(1).optional(),
    /** Count of FAILed checks by business-impact tier. Additive, optional. */
    failed_by_tier: z
      .object({
        P0: z.number().int().min(0),
        P1: z.number().int().min(0),
        P2: z.number().int().min(0),
        P3: z.number().int().min(0),
        P4: z.number().int().min(0),
      })
      .strict()
      .optional(),
    /**
     * True when `report.status === "FAIL"` — consumers who prefer a boolean
     * signal over enum-comparing against the full status. Derived from
     * status in the same decision. Additive, optional. (v0.11.1+)
     */
    gate_tripped: z.boolean().optional(),
    /**
     * Count of FAILed checks that were tolerated (below --fail-on-tier or
     * downgraded via tier_overrides). Non-zero implies status is
     * PASS_WITH_WARNINGS. Additive, optional. (v0.11.1+)
     */
    tolerated_warnings: z.number().int().min(0).optional(),
    /**
     * Sum of cost_usd across all check diagnoses fired during this run.
     * Absent (or 0) when no diagnosis fired or all hit cache. Cache hits
     * carry no cost_usd by design — this aggregate reflects only fresh
     * Claude invocations, i.e. THIS deploy's Anthropic spend. Sourced from
     * the Claude Code CLI envelope's total_cost_usd. Additive, optional. (v0.17.1+)
     */
    diagnosis_total_cost_usd: z.number().nonnegative().optional(),
  })
  .strict();
export type Summary = z.infer<typeof SummarySchema>;

export const ReportSchema = z
  .object({
    version: z.literal("1"),
    project_id: ProjectIdSchema,
    env: z.string().min(1),
    base_url: z.string().url().optional(),
    started_at: z.string().datetime(),
    ended_at: z.string().datetime(),
    duration_ms: z.number().int().min(0),
    status: RunStatusSchema,
    regression: z.boolean().optional(),
    /** Infrastructure-flake retry counters. Present when any retry was consumed. */
    infra_retries: z
      .object({
        attempted: z.number().int().min(0),
        succeeded: z.number().int().min(0),
      })
      .strict()
      .optional(),
    summary: SummarySchema,
    /** Per-finding diff vs. previous run. Omitted on first run. */
    diff: DiffSummarySchema.optional(),
    checks: z.array(CheckResultSchema),
    fingerprint: z.string().regex(/^verify:[a-z0-9][a-z0-9-]*:[^:]+:[a-z0-9,-]*$/),
    artifacts_dir: z.string().min(1),
    verify_version: z.string().optional(),
    runner_host: z.string().optional(),
  })
  .strict();

export type Report = z.infer<typeof ReportSchema>;
