import { hostname } from "node:os";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ALL_CHECKS } from "../checks/registry.js";
import type { Check, CheckContext } from "../checks/types.js";
import type {
  BrowserEngine,
  CheckResult,
  EnvConfig,
  Issue,
  Manifest,
  Report,
  RunStatus,
  Summary,
  Tier,
  Viewport,
} from "../schemas.js";
import { ManifestSchema, ReportSchema, TIER_ORDER, tierAtLeast } from "../schemas.js";
import { SecretResolutionError, resolveManifestSecrets } from "../secrets/resolver.js";
import { createLogger, type Logger, appendJsonLine } from "../util/logger.js";
import { expanduser } from "../util/expanduser.js";
import { createRetryBudget, type RetryBudget } from "../util/retry.js";
import { withTimeout } from "../util/timeout.js";
import { runDiagnoses } from "../diagnosis/runner.js";
import { detectStack } from "./detect-stack.js";
import { BrowserPool } from "./context.js";
import { handleConsent } from "./consent.js";
import { computeDiff } from "./diff.js";
import { bootstrapAuthState } from "./auth-bootstrap.js";
import {
  buildRunDirPath,
  evidenceRelPath,
  initEvidenceLayout,
  readPreviousReport,
  updateLatestSymlink,
  writeReport,
} from "./evidence.js";
import { computeFingerprint } from "./fingerprint.js";

const DEFAULT_TIMEOUTS = { per_check_ms: 30_000, per_route_ms: 60_000, per_run_ms: 600_000 };

/**
 * Sum per-check diagnosis.cost_usd into a run-level total.
 *
 * Returns `undefined` when the sum would be zero (no diagnoses fired, all
 * hit cache, or all costs absent). Downstream pipelines that aggregate
 * spend can treat `undefined` and `0` identically; emitting absent keeps
 * the wire smaller and reserves the field's presence as a real signal.
 *
 * Exported for unit tests; the orchestrator inlines it once.
 */
export function computeDiagnosisTotalCost(checks: ReadonlyArray<CheckResult>): number | undefined {
  const total = checks.reduce((sum, c) => sum + (c.diagnosis?.cost_usd ?? 0), 0);
  return total > 0 ? total : undefined;
}

const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
let VERIFY_VERSION = "0.0.0";
try {
  VERIFY_VERSION = (JSON.parse(await readFile(pkgPath, "utf8")) as { version?: string }).version ?? "0.0.0";
} catch {
  // running in a context without package.json alongside dist; leave default
}

export interface RunOptions {
  manifestPath: string;
  env: string;
  checksToRun?: string[];
  /**
   * Route filter — when provided, runs only against routes in this list (must
   * be a subset of the env's route list). Used by `verify recheck` to scope
   * a re-verification to the route that produced a finding. Empty array
   * means "no routes" — caller error.
   */
  routesToRun?: string[];
  projectRoot: string;
  runDirOverride?: string;
  logger?: Logger;
  now?: () => Date;
  /**
   * Exit-code gate by business-impact tier. Exit 1 only when a FAILed check's
   * tier is at or above this threshold (P0 is most severe). Default `P4` (any
   * FAIL → exit 1, i.e., current behavior). Set to e.g., `P1` in CI to ignore
   * P2–P4 findings.
   */
  failOnTier?: Tier;
  /**
   * Append `?_verify=<runId>` to main-document URLs to bypass CDN caches.
   * Default `true` — post-deploy runs routinely hit stale CloudFront/edge
   * caches otherwise. Set to `false` when the origin treats unknown query
   * params as cache-varying (rare; would cause cache fragmentation).
   */
  cachebust?: boolean;
  /**
   * Authorize stripe-checkout-live to make a real charge + immediate refund.
   * Default `false` — the live check SKIPs without this flag set explicitly
   * per-invocation. CI pipelines should NEVER set this implicitly; live
   * payments are operator-initiated only.
   */
  allowLivePayments?: boolean;
}

export interface RunOutcome {
  report: Report;
  reportPath: string;
  exitCode: 0 | 1 | 2;
}

export async function runOnce(opts: RunOptions): Promise<RunOutcome> {
  const now = opts.now ?? (() => new Date());
  const logger = opts.logger ?? createLogger();

  const manifestRaw = JSON.parse(await readFile(opts.manifestPath, "utf8")) as unknown;
  const parse = ManifestSchema.safeParse(manifestRaw);
  if (!parse.success) {
    return buildErrorOutcome({
      projectRoot: opts.projectRoot,
      projectId: extractProjectIdForError(manifestRaw),
      env: opts.env,
      now: now(),
      message: `manifest invalid: ${parse.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      logger,
    });
  }
  let manifestParsed: Manifest;
  try {
    manifestParsed = resolveManifestSecrets(parse.data);
  } catch (err: unknown) {
    const message =
      err instanceof SecretResolutionError
        ? err.message
        : `secret resolution failed: ${err instanceof Error ? err.message : String(err)}`;
    return buildErrorOutcome({
      projectRoot: opts.projectRoot,
      projectId: parse.data.project_id,
      env: opts.env,
      now: now(),
      message,
      logger,
    });
  }
  const manifest = await mergeExternalSuppressions(manifestParsed, opts.projectRoot, logger);
  // Stash the resolved env name so env-scoped suppressions can match. The
  // schema intentionally omits `_active_env`; callers never set it. Read-only
  // runtime hint consumed by matchSuppression().
  (manifest as Manifest & { _active_env?: string })._active_env = opts.env;

  const envConfig = manifest.envs[opts.env];
  if (envConfig === undefined) {
    return buildErrorOutcome({
      projectRoot: opts.projectRoot,
      projectId: manifest.project_id,
      env: opts.env,
      now: now(),
      message: `env '${opts.env}' not in manifest.envs (available: ${Object.keys(manifest.envs).join(", ")})`,
      logger,
    });
  }

  const startedAt = now();
  const runDir = opts.runDirOverride ?? buildRunDirPath(opts.projectRoot, manifest.project_id, opts.env, startedAt);
  const runId = startedAt.toISOString().replace(/[:.]/g, "-");
  const layout = await initEvidenceLayout(runDir);
  const viewports: Viewport[] = manifest.viewports ?? ["desktop"];
  const timeouts = {
    per_check_ms: manifest.timeouts?.per_check_ms ?? DEFAULT_TIMEOUTS.per_check_ms,
    per_route_ms: manifest.timeouts?.per_route_ms ?? DEFAULT_TIMEOUTS.per_route_ms,
    per_run_ms: manifest.timeouts?.per_run_ms ?? DEFAULT_TIMEOUTS.per_run_ms,
  };
  const cachebust = opts.cachebust !== false;

  const checks = selectChecks(opts.checksToRun);
  const browsers: BrowserEngine[] = manifest.browsers ?? ["chromium"];
  const pool = new BrowserPool(logger.child({ component: "browser" }));

  const aggregate = new Map<string, CheckResult>();
  // Shared retry budget caps infra retries across the entire run. Default 8
  // means a broadly flaky origin doesn't silently consume infinite retries.
  const retryBudget = createRetryBudget(8);

  try {
    await pool.launch(browsers);

    // Pre-route auth bootstrap when persist_session is enabled.
    // Establishes a session ONCE before the per-route loop and seeds the
    // resulting StorageState into every BrowserContext spun for route capture.
    // Without this, authenticated routes hit /login redirects and any
    // mount-time React error in the post-login UI is unreachable.
    const effectiveAuth = envConfig.auth ?? manifest.auth;
    let skipProtectedRoutes = false;
    if (effectiveAuth?.persist_session === true) {
      const firstBrowser = browsers[0]!;
      const browser = pool.getBrowser(firstBrowser);
      if (browser !== undefined) {
        const bootstrap = await bootstrapAuthState({
          manifest,
          auth: effectiveAuth,
          baseOrigin: envConfig.base_url,
          browser,
        });
        if (bootstrap.ok) {
          pool.setStorageState(bootstrap.state);
          logger.info("auth.bootstrap.ok", { duration_ms: bootstrap.durationMs });
        } else {
          // Surface as an auth-flow ERROR (tier P0) and skip protected routes.
          // Running those routes unauthenticated would mask the bootstrap
          // failure with misleading /login PASSes (a protected page would
          // appear as console-errors PASS because the check actually ran on
          // the redirected /login page).
          logger.error("auth.bootstrap.failed", { error: bootstrap.error });
          aggregate.set("auth-flow", {
            id: "auth-flow",
            status: "ERROR",
            tier: "P0",
            issues: [
              {
                route: effectiveAuth.login_url,
                message: bootstrap.error,
                severity: "error",
              },
            ],
            evidence: {},
            duration_ms: bootstrap.durationMs,
            details: {
              skipped_protected_routes: effectiveAuth.protected_routes ?? [],
            },
          });
          skipProtectedRoutes = true;
        }
      }
    }

    await withTimeout(
      runAllRoutesAndViewports(
        pool,
        manifest,
        envConfig,
        browsers,
        viewports,
        checks,
        layout,
        timeouts,
        logger,
        aggregate,
        now,
        {
          cachebust,
          runId,
          retryBudget,
          tracesDir: layout.traces,
          skipProtectedRoutes,
          ...(opts.routesToRun !== undefined ? { routesFilter: opts.routesToRun } : {}),
          ...(opts.allowLivePayments === true ? { allowLivePayments: true } : {}),
        },
      ),
      timeouts.per_run_ms,
      "run.total",
    );
  } catch (err: unknown) {
    logger.error("run.error", { error: err instanceof Error ? err.message : String(err) });
    return buildErrorOutcome({
      projectRoot: opts.projectRoot,
      projectId: manifest.project_id,
      env: opts.env,
      now: now(),
      message: `run error: ${err instanceof Error ? err.message : String(err)}`,
      logger,
      runDirOverride: runDir,
    });
  } finally {
    await pool.close();
  }

  const checksArr = Array.from(aggregate.values());
  // v0.11.1 coherence contract: deriveStatus takes failOnTier so exit code
  // and status are derived from a single decision. deriveExitCode becomes a
  // trivial 1:1 map of status — they cannot disagree by construction.
  const status: RunStatus = deriveStatus(checksArr, opts.failOnTier);
  const fingerprint = computeFingerprint({ project_id: manifest.project_id, env: opts.env, checks: checksArr });
  const endedAt = now();

  const prevReport = await readPreviousReport(opts.projectRoot, manifest.project_id, opts.env);
  // Regression = previous run was clean-green (PASS) and this one blocks the gate.
  // PASS_WITH_WARNINGS following PASS is NOT a regression (consumer opted into
  // tolerating them) — but it IS a new signal, and the briefing surfaces it.
  const regression = status === "FAIL" && prevReport?.status === "PASS";
  const diff = computeDiff(checksArr, prevReport);

  // Derive summary route count from the same helper the per-route loop uses.
  // Earlier this re-computed the route list inline and missed the auto-
  // promotion of auth.protected_routes (a 2-route summary when 6 were
  // actually visited).
  const filteredRoutesForSummary = computeEffectiveRoutes({
    manifest,
    envConfig,
    ...(opts.routesToRun !== undefined ? { routesFilter: opts.routesToRun } : {}),
    // skipProtectedRoutes intentionally omitted — even when the bootstrap
    // failed and protected routes were skipped during execution, the summary
    // still reports them as "checked" (the auth-flow ERROR result already
    // signals the truth). Mirror that behavior elsewhere.
  });
  const summary = buildSummary(
    checksArr,
    filteredRoutesForSummary.length,
    viewports.length,
    browsers.length,
    status,
    opts.failOnTier,
  );

  const report: Report = {
    version: "1",
    project_id: manifest.project_id,
    env: opts.env,
    base_url: envConfig.base_url,
    started_at: startedAt.toISOString(),
    ended_at: endedAt.toISOString(),
    duration_ms: endedAt.getTime() - startedAt.getTime(),
    status,
    summary,
    diff,
    checks: checksArr,
    fingerprint,
    artifacts_dir: layout.root,
    verify_version: VERIFY_VERSION,
    runner_host: hostname(),
    ...(regression ? { regression: true } : {}),
    // Only stamp infra_retries when at least one retry was consumed — keeps
    // clean runs' reports unchanged (no noise field = no noise).
    ...(retryBudget.attempted > 0
      ? { infra_retries: { attempted: retryBudget.attempted, succeeded: retryBudget.succeeded } }
      : {}),
  };

  // AI-assisted diagnosis (v0.9.0 T10). Advisory-only; never blocks the run.
  // Opt-in via manifest.diagnosis.enabled.
  if (manifest.diagnosis?.enabled === true && status === "FAIL") {
    const failing = checksArr.filter((c) => c.status === "FAIL");
    try {
      const stack = await detectStack(opts.projectRoot).catch(() => "generic" as const);
      const diagnoses = await runDiagnoses(
        failing,
        {
          projectId: manifest.project_id,
          env: opts.env,
          report,
          priorReport: prevReport,
          stack,
        },
        {
          logger: logger.child({ component: "diagnosis" }),
          maxPerRun: manifest.diagnosis.max_per_run ?? 10,
          concurrency: manifest.diagnosis.concurrency ?? 3,
          cacheTtlDays: manifest.diagnosis.cache_ttl_days ?? 7,
          ...(manifest.diagnosis.model !== undefined ? { model: manifest.diagnosis.model } : {}),
        },
      );
      for (const check of report.checks) {
        const result = diagnoses.get(check.id);
        if (result?.diagnosis !== null && result?.diagnosis !== undefined) {
          check.diagnosis = result.diagnosis;
        }
      }
      // v0.17.1 — aggregate per-check cost_usd into summary. Only fresh
      // diagnoses carry cost (cache hits strip it on write); sum reflects
      // the run's Anthropic spend. Set only when nonzero so "no diagnosis
      // fired" and "all cache hits" both serialize as absent — semantically
      // the same answer for cost-attribution consumers.
      const diagnosisTotal = computeDiagnosisTotalCost(report.checks);
      if (diagnosisTotal !== undefined) {
        report.summary.diagnosis_total_cost_usd = diagnosisTotal;
      }
    } catch (e: unknown) {
      logger.warn("diagnosis.batch_failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  const validated = ReportSchema.safeParse(report);
  if (!validated.success) {
    logger.error("report.schema_violation", { issues: validated.error.issues });
    throw new Error(`internal: constructed report violates schema: ${validated.error.message}`);
  }

  const reportPath = await writeReport(layout, report);
  await updateLatestSymlink(runDir);
  await appendEvent(manifest, report, logger);

  const exitCode = deriveExitCode(status);
  return { report, reportPath, exitCode };
}

/**
 * Coherence contract (v0.11.1+): exit code is a trivial 1:1 map of status.
 * All tier-gate semantics live in deriveStatus(). This function cannot
 * disagree with report.status — they're the same decision.
 */
export function deriveExitCode(status: RunStatus): 0 | 1 | 2 {
  if (status === "ERROR") return 2;
  if (status === "FAIL") return 1;
  return 0; // PASS or PASS_WITH_WARNINGS — consumer's gate passed
}

/**
 * Single source of truth for the effective route set per env.
 *
 * Both the per-route loop AND the summary's `routes_checked` count must
 * derive from the same calculation; otherwise the report misleads operators
 * about what was actually checked. Previously the summary used the raw
 * envConfig.routes (no auto-promotion), so reports could claim 2 routes
 * when 6 were actually visited.
 *
 * Order semantics: declared routes first, then auto-promoted protected_routes
 * (deduped, preserving original order).
 */
export function computeEffectiveRoutes(opts: {
  manifest: Manifest;
  envConfig: EnvConfig;
  routesFilter?: string[];
  skipProtectedRoutes?: boolean;
}): string[] {
  const effectiveAuth = opts.envConfig.auth ?? opts.manifest.auth;
  const protectedRoutes = effectiveAuth?.protected_routes ?? [];
  const baseRoutes = opts.envConfig.routes ?? opts.manifest.routes;
  const promoted = protectedRoutes.filter((r) => !baseRoutes.includes(r));
  const envRoutes = [...baseRoutes, ...promoted];
  let activeRoutes =
    opts.routesFilter !== undefined && opts.routesFilter.length > 0
      ? envRoutes.filter((r) => opts.routesFilter!.includes(r))
      : envRoutes;
  if (opts.skipProtectedRoutes === true) {
    activeRoutes = activeRoutes.filter((r) => !protectedRoutes.includes(r));
  }
  return activeRoutes;
}

async function runAllRoutesAndViewports(
  pool: BrowserPool,
  manifest: Manifest,
  envConfig: EnvConfig,
  browsers: readonly BrowserEngine[],
  viewports: Viewport[],
  checks: readonly Check[],
  layout: { root: string },
  timeouts: typeof DEFAULT_TIMEOUTS,
  logger: Logger,
  aggregate: Map<string, CheckResult>,
  now: () => Date,
  runCtx: {
    cachebust: boolean;
    runId: string;
    retryBudget?: RetryBudget;
    routesFilter?: string[];
    tracesDir?: string;
    allowLivePayments?: boolean;
    /** v0.14.0 — when set, the orchestrator already SKIPped these routes due to bootstrap failure; the per-route loop must skip them too. */
    skipProtectedRoutes?: boolean;
  },
): Promise<void> {
  const baseRoutes = envConfig.routes ?? manifest.routes;
  const activeRoutes = computeEffectiveRoutes({
    manifest,
    envConfig,
    ...(runCtx.routesFilter !== undefined ? { routesFilter: runCtx.routesFilter } : {}),
    ...(runCtx.skipProtectedRoutes === true ? { skipProtectedRoutes: true } : {}),
  });
  // Resolve env-level overrides into a view the checks see. Checks stay
  // env-agnostic; the orchestrator is the only thing that knows about envs.
  const activeManifest: Manifest = {
    ...manifest,
    routes: activeRoutes.length > 0 ? activeRoutes : baseRoutes,
    ...(envConfig.auth !== undefined ? { auth: envConfig.auth } : {}),
  };
  const firstViewport = viewports[0];
  const firstBrowser = browsers[0];
  for (const engine of browsers) {
    for (const route of activeRoutes) {
      for (const viewport of viewports) {
        const url = applyCachebust(envConfig.base_url + route, runCtx.cachebust, runCtx.runId);
        logger.debug("route.start", { engine, route, viewport });

        const capture = await pool.captureRoute(
          engine,
          viewport,
          envConfig,
          url,
          timeouts.per_route_ms,
          runCtx.retryBudget,
          runCtx.tracesDir !== undefined ? { outDir: runCtx.tracesDir, route } : undefined,
        );
        await handleConsent(capture.page, manifest, logger).catch(() => ({}));

        // v0.14.0 — interaction tracking. firstInteractionAt becomes ms-since-
        // route-start the first time any check calls markInteraction(). The
        // origin matches what context.ts uses for ConsoleEvent.timestamp_ms,
        // so console-errors can compare timestamps directly to classify each
        // event as "mount" (before) or "interaction" (after).
        const interactionOrigin = performance.now();
        let firstInteractionAt: number | null = null;
        const ctx: CheckContext = {
          page: capture.page,
          consoleMessages: capture.consoleMessages,
          consoleEvents: capture.consoleEvents,
          networkEvents: capture.networkEvents,
          logger: logger.child({ engine, route, viewport }),
          evidenceDir: layout.root,
          browser: engine,
          ...(runCtx.retryBudget !== undefined ? { retryBudget: runCtx.retryBudget } : {}),
          ...(runCtx.allowLivePayments === true ? { allowLivePayments: true } : {}),
          firstInteractionAt: null,
          markInteraction(): void {
            if (firstInteractionAt !== null) return;
            firstInteractionAt = Math.round(performance.now() - interactionOrigin);
            // Reflect onto the ctx field so checks reading it directly observe the change.
            (this as { firstInteractionAt: number | null }).firstInteractionAt = firstInteractionAt;
          },
          now,
        };

        for (const check of checks) {
          if (check.viewport_agnostic === true && viewport !== firstViewport) continue;
          // viewport_agnostic checks are also browser-agnostic by default —
          // their decisions don't depend on rendering engine. Saves redundant
          // HTTP roundtrips on robots.txt/sitemap.xml fetches.
          if (check.viewport_agnostic === true && engine !== firstBrowser) continue;
          const result = await runCheckSafely(check, ctx, activeManifest, route, viewport, timeouts.per_check_ms);
          // Tag per-issue browser when running multi-browser so the briefing
          // surfaces Safari-only vs Firefox-only findings with clarity. Single-
          // browser runs stay unchanged (no browser field on issues).
          if (browsers.length > 1) {
            for (const issue of result.issues) {
              if (issue.browser === undefined) issue.browser = engine;
            }
          }
          // Attach the trace path to EVERY check result for this route+viewport —
          // any failing check benefits from a linked trace in the briefing layer.
          if (capture.tracePath !== undefined && result.evidence.trace === undefined) {
            result.evidence.trace = capture.tracePath;
          }
          mergeCheckResult(aggregate, result);
        }

        await capture.page.close().catch(() => {});
      }
    }
  }
}

const DEFAULT_TIER = "P2" as const;

/**
 * Append a `_verify=<runId>` query parameter to a URL to bypass CDN caches
 * on post-deploy runs. Preserves any existing query string and fragment. A
 * no-op when `enabled` is false.
 *
 * Rationale: CloudFront + S3 default to caching by full URL including query
 * string; an unrecognized param is typically passed through and cached per
 * unique value. For one-shot verify runs that's desirable — each run gets
 * its own cache key, so the origin is forced to serve fresh content.
 * Consumers whose CDN/origin treats unknown params as cache-breaking
 * cardinality problems can opt out via `--no-cachebust`.
 */
export function applyCachebust(url: string, enabled: boolean, runId: string): string {
  if (!enabled) return url;
  const sep = url.includes("?") ? "&" : "?";
  const [base, frag] = url.split("#");
  const withParam = `${base!}${sep}_verify=${encodeURIComponent(runId)}`;
  return frag !== undefined ? `${withParam}#${frag}` : withParam;
}

async function runCheckSafely(
  check: Check,
  ctx: CheckContext,
  manifest: Manifest,
  route: string,
  viewport: Viewport,
  timeoutMs: number,
): Promise<CheckResult> {
  const start = performance.now();
  // Resolution order: manifest.tier_overrides[check.id] > check.tier > DEFAULT_TIER.
  // Consumers override authoring-time tier via their manifest. Overrides always
  // take precedence — even over checks that stamp their own tier on the result.
  const override = manifest.tier_overrides?.[check.id];
  const tier = override ?? check.tier ?? DEFAULT_TIER;
  try {
    const result = await withTimeout(check.run(ctx, manifest, route, viewport), timeoutMs, `check.${check.id}`);
    // Overrides take precedence even when the check stamped a tier on result.
    // Keeps the "consumer has the last word" semantics for tier_overrides.
    if (override !== undefined || result.tier === undefined) result.tier = tier;
    return result;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const issue: Issue = { route, viewport, message: `check crashed: ${message}`, severity: "error" };
    return {
      id: check.id,
      status: "ERROR",
      tier,
      issues: [issue],
      evidence: {},
      duration_ms: Math.round(performance.now() - start),
    };
  }
}

/**
 * Merge a per-(browser × route × viewport) CheckResult into the aggregate
 * for its check id. Issues concatenate; details merge per-field via
 * `mergeDetails`; tier/status worst-of; evidence first-wins per-key.
 *
 * Exported for direct testing of the issues↔details consistency contract.
 * See `tests/unit/runner/details-aggregation.test.ts`.
 */
export function mergeCheckResult(aggregate: Map<string, CheckResult>, r: CheckResult): void {
  const existing = aggregate.get(r.id);
  if (existing === undefined) {
    aggregate.set(r.id, { ...r, ...(r.details !== undefined ? { details: { ...r.details } } : {}) });
    return;
  }
  existing.issues.push(...r.issues);
  existing.duration_ms += r.duration_ms;
  if (r.suppressed_issue_count !== undefined) {
    existing.suppressed_issue_count = (existing.suppressed_issue_count ?? 0) + r.suppressed_issue_count;
  }
  for (const [k, v] of Object.entries(r.evidence)) {
    if (existing.evidence[k] === undefined) existing.evidence[k] = v;
  }
  existing.status = worstStatus(existing.status, r.status);
  // v0.14.0 — worst-of tier merge. Without this, a check that PASSes on /a
  // (tier defaults to P2) and then FAILs on /b at P0 would aggregate as P2
  // because the first call's tier wins. console-errors v0.14 surfaces this:
  // /dashboard PASSes (tier P2), /agreements FAILs at P0 (mount stage), the
  // aggregate must reflect the worst-of (P0). Symmetric to worstStatus().
  if (existing.tier !== undefined && r.tier !== undefined) {
    if (TIER_ORDER.indexOf(r.tier) < TIER_ORDER.indexOf(existing.tier)) existing.tier = r.tier;
  } else if (r.tier !== undefined) {
    existing.tier = r.tier;
  }
  // Per-field details merge — see mergeDetails for semantics. Pre-2026-04-27
  // this branch only handled the explicit `errors[]` array used by
  // console-errors and silently kept first-wins for every other field. That
  // diverged accessibility's `violations_total` from the actual issues count
  // when (route × viewport) invocations had different counts.
  if (r.details !== undefined) {
    existing.details = mergeDetails(existing.details, r.details);
  }
}

/**
 * Merge two details payloads field-by-field with type-aware semantics:
 *
 * - **numbers** are summed (counters: violations_total, scripts_scanned,
 *   passes_total, etc.). This is the central correctness fix — accessibility's
 *   pre-fix `violations_total` reflected only the FIRST invocation, making the
 *   reported count contradict the issue list.
 * - **booleans** are OR-ed (capacity flags: scripts_capped, capped, truncated).
 * - **arrays** are concatenated (errors[] from console-errors, etc.).
 * - **strings, scalars, and objects** prefer the first non-undefined value
 *   (version stamps, threshold names, config snapshots — these should be
 *   stable across invocations; first-wins keeps the report deterministic).
 *
 * Pure function, side-effect free. Returns a new object — does not mutate
 * either input.
 */
export function mergeDetails(
  existing: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  if (existing === undefined) return { ...incoming };
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, val] of Object.entries(incoming)) {
    const cur = merged[key];
    if (cur === undefined) {
      merged[key] = val;
      continue;
    }
    if (typeof cur === "number" && typeof val === "number") {
      merged[key] = cur + val;
      continue;
    }
    if (typeof cur === "boolean" && typeof val === "boolean") {
      merged[key] = cur || val;
      continue;
    }
    if (Array.isArray(cur) && Array.isArray(val)) {
      merged[key] = [...(cur as unknown[]), ...(val as unknown[])];
      continue;
    }
    // Type mismatch or scalar string/object: keep first-wins.
  }
  return merged;
}

function worstStatus(a: CheckResult["status"], b: CheckResult["status"]): CheckResult["status"] {
  // SKIP is transparent: merging any real status with SKIP preserves the real status.
  // A check that ran on one route and SKIPped on another should aggregate as the
  // real result, not be hidden as SKIP.
  if (a === "SKIP") return b;
  if (b === "SKIP") return a;
  const order: CheckResult["status"][] = ["PASS", "FAIL", "ERROR"];
  return order.indexOf(a) >= order.indexOf(b) ? a : b;
}

function selectChecks(ids?: string[]): readonly Check[] {
  if (ids === undefined || ids.length === 0) return ALL_CHECKS;
  const set = new Set(ids);
  return ALL_CHECKS.filter((c) => set.has(c.id));
}

/**
 * Coherence contract (v0.11.1+):
 *   ERROR              — any check ERRORed (verify itself broke on that check)
 *   FAIL               — at least one FAIL at-or-above the gate tier
 *                        (or any FAIL when no gate is set)
 *   PASS_WITH_WARNINGS — FAILs exist but all fall BELOW --fail-on-tier
 *                        (the consumer opted into tolerating them)
 *   PASS               — zero FAILs
 *
 * Exit code is a trivial 1:1 map. See deriveExitCode(). The two cannot
 * disagree by construction.
 */
export function deriveStatus(checks: CheckResult[], failOnTier?: Tier): RunStatus {
  if (checks.some((c) => c.status === "ERROR")) return "ERROR";
  const fails = checks.filter((c) => c.status === "FAIL");
  if (fails.length === 0) return "PASS";
  if (failOnTier === undefined) return "FAIL";
  const anyBlocking = fails.some((c) => tierAtLeast(c.tier ?? "P2", failOnTier));
  return anyBlocking ? "FAIL" : "PASS_WITH_WARNINGS";
}

/**
 * Count FAILs that fell below the gate (thus tolerated). Used by buildSummary
 * to populate `tolerated_warnings`. When no gate is set, no fails are
 * tolerated (return 0) — the status would be FAIL in that case anyway.
 */
function countToleratedWarnings(checks: CheckResult[], failOnTier: Tier | undefined): number {
  if (failOnTier === undefined) return 0;
  return checks.filter((c) => c.status === "FAIL" && !tierAtLeast(c.tier ?? "P2", failOnTier)).length;
}

function buildSummary(
  checks: CheckResult[],
  routeCount: number,
  viewportCount: number,
  browserCount: number,
  status: RunStatus,
  failOnTier?: Tier,
): Summary {
  const failedByTier = { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 };
  for (const c of checks) {
    if (c.status !== "FAIL") continue;
    const t = c.tier ?? "P2";
    failedByTier[t] += 1;
  }
  const tolerated = countToleratedWarnings(checks, failOnTier);
  const gateTripped = status === "FAIL";
  return {
    checks_run: checks.length,
    checks_passed: checks.filter((c) => c.status === "PASS").length,
    checks_failed: checks.filter((c) => c.status === "FAIL").length,
    checks_error: checks.filter((c) => c.status === "ERROR").length,
    checks_skipped: checks.filter((c) => c.status === "SKIP").length,
    routes_checked: routeCount,
    viewports_checked: viewportCount,
    // Only stamp when multi-browser — single-browser runs stay wire-identical
    // to v0.7 reports so consumers' diff tooling sees no spurious churn.
    ...(browserCount > 1 ? { browsers_checked: browserCount } : {}),
    failed_by_tier: failedByTier,
    // v0.11.1: coherence-contract additions. `gate_tripped` is a boolean
    // shorthand of `status === "FAIL"`; stamped unconditionally so consumers
    // have a stable schema. `tolerated_warnings` surfaces the count of FAILs
    // tolerated below --fail-on-tier; stamped only when >0 for noise
    // discipline (clean runs stay field-free).
    gate_tripped: gateTripped,
    ...(tolerated > 0 ? { tolerated_warnings: tolerated } : {}),
  };
}

// readPreviousReport now lives in src/runner/evidence.ts and is env-scoped
// (lookup at runs/<projectId>/<env>/latest/report.json). Imported above.

async function appendEvent(manifest: Manifest, report: Report, logger: Logger): Promise<void> {
  const path = expanduser("~/.verify/events.jsonl");
  await appendJsonLine(path, {
    ts: report.ended_at,
    project_id: manifest.project_id,
    env: report.env,
    status: report.status,
    duration_ms: report.duration_ms,
    fingerprint: report.fingerprint,
    run_dir: report.artifacts_dir,
  }).catch(() => {
    // never fail the run over an event-log write
  });
  // Dual-write to SQLite history store (v0.9.0 T12). Powers the v1.0.0
  // dashboard + `verify fleet --trend`. JSONL feed stays canonical through
  // v1.1.0 — readers that were built against it see no disruption.
  // v0.9.1: logger threads through so SQLite write failures are observable
  // via `fleet.storage.record_failed` instead of silently swallowed.
  try {
    const { recordReport } = await import("../fleet/storage.js");
    recordReport(report, logger.child({ component: "fleet" }));
  } catch (e: unknown) {
    logger.warn("fleet.storage.import_failed", { error: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * Look for `.verify-suppress.json` in the consumer's project root and merge
 * its `suppressions[]` into manifest.suppressions[]. Backward-compatible:
 * inline manifest suppressions continue to work unchanged. The separate file
 * is for ergonomics — keep volatile, dated suppression entries out of the
 * static manifest config.
 *
 * Validation is permissive: malformed files log a warning and are ignored,
 * not fatal. Run continues with whatever inline suppressions exist.
 */
async function mergeExternalSuppressions(manifest: Manifest, projectRoot: string, logger: Logger): Promise<Manifest> {
  const path = resolve(projectRoot, ".verify-suppress.json");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return manifest; // file absent — no-op
  }
  let parsed: { version?: string; suppressions?: unknown };
  try {
    parsed = JSON.parse(raw) as { version?: string; suppressions?: unknown };
  } catch (e: unknown) {
    logger.warn("suppressions.invalid_json", {
      path,
      error: e instanceof Error ? e.message : String(e),
    });
    return manifest;
  }
  if (parsed.version !== "1") {
    logger.warn("suppressions.bad_version", { path, version: parsed.version });
    return manifest;
  }
  if (!Array.isArray(parsed.suppressions)) {
    logger.warn("suppressions.not_array", { path });
    return manifest;
  }
  // Validate the external suppressions against the manifest's own
  // Suppression schema by parsing a synthetic full manifest. Anything that
  // doesn't fit the schema is dropped with a warning — better than risking
  // runtime AttributeErrors inside matchSuppression.
  const candidate: Manifest = {
    ...manifest,
    suppressions: [
      ...(manifest.suppressions ?? []),
      ...(parsed.suppressions as unknown[] as Manifest["suppressions"] & object),
    ],
  };
  const validated = ManifestSchema.safeParse(candidate);
  if (!validated.success) {
    logger.warn("suppressions.validation_failed", {
      path,
      errors: validated.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    });
    return manifest;
  }
  logger.debug("suppressions.merged", {
    path,
    inline_count: manifest.suppressions?.length ?? 0,
    external_count: parsed.suppressions.length,
  });
  return validated.data;
}

function extractProjectIdForError(raw: unknown): string {
  if (
    raw !== null &&
    typeof raw === "object" &&
    "project_id" in raw &&
    typeof (raw as { project_id: unknown }).project_id === "string"
  ) {
    return (raw as { project_id: string }).project_id;
  }
  return "unknown";
}

async function buildErrorOutcome(args: {
  projectRoot: string;
  projectId: string;
  env: string;
  now: Date;
  message: string;
  logger: Logger;
  runDirOverride?: string;
}): Promise<RunOutcome> {
  const runDir = args.runDirOverride ?? buildRunDirPath(args.projectRoot, args.projectId, args.env, args.now);
  const layout = await initEvidenceLayout(runDir);
  const checks: CheckResult[] = [
    {
      id: "runner",
      status: "ERROR",
      issues: [{ route: "/", message: args.message, severity: "error" }],
      evidence: {},
      duration_ms: 0,
    },
  ];
  const report: Report = {
    version: "1",
    project_id: args.projectId,
    env: args.env,
    started_at: args.now.toISOString(),
    ended_at: args.now.toISOString(),
    duration_ms: 0,
    status: "ERROR",
    summary: {
      checks_run: 1,
      checks_passed: 0,
      checks_failed: 0,
      checks_error: 1,
      checks_skipped: 0,
      routes_checked: 0,
      viewports_checked: 0,
    },
    checks,
    fingerprint: `verify:${args.projectId}:${args.env}:runner`,
    artifacts_dir: layout.root,
    verify_version: VERIFY_VERSION,
    runner_host: hostname(),
  };
  const reportPath = await writeReport(layout, report);
  await updateLatestSymlink(runDir);
  args.logger.error("runner.error", { message: args.message });
  return { report, reportPath, exitCode: 2 };
}

// eslint has no opinion here; silence unused import warning in final bundle
void evidenceRelPath;
