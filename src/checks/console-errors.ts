// console-errors check, rewritten for authenticated mount-time hardening.
// Same id (`console-errors`), same fingerprint discipline (one finding per
// check per route per viewport), strict superset of signal capture.
//
// Captures three event kinds:
//   - console.error       JS-side console messages
//   - pageerror           uncaught JavaScript exceptions (the React mount
//                         class that white-screens the UI)
//   - crash               renderer process death (OOM / segfault)
//
// Classifies each by `stage`:
//   • mount       — pre-first-interaction (white-screen class). Default tier P0.
//   • interaction — during scripted click/fill/submit. Default tier P1.
//   • warning     — console.warn or recoverable. Default tier P2.
//
// Resolves stack frames against served `.map` files (best-effort; opt-out via
// expectations.console_errors.source_map_resolve = false). Frames that can't
// be resolved keep their raw form and stamp source_mapped: false.
//
// Writes a JSON sidecar at evidenceDir/console-errors/<route>-<viewport>.errors.json
// for trace-viewer correlation; the same data is structured into result.details.errors[].

import { mkdir, writeFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";

import type { ConsoleErrorsExpectation, ConsoleErrorsTierByStage, Issue, IssueStage, Tier } from "../schemas.js";
import type { Check, ConsoleEvent } from "./types.js";
import { TIER_ORDER } from "../schemas.js";
import { emptyResult, matchSuppression } from "./types.js";
import { parseStack } from "./console-errors-stack.js";
import { createSourceMapCache, resolveFrames, type ResolvedFrame } from "../util/source-map.js";

const DEFAULT_TIER_BY_STAGE: Required<ConsoleErrorsTierByStage> = {
  mount: "P0",
  interaction: "P1",
  warning: "P2",
};
const DEFAULT_MAX_FRAMES = 40;
const PER_CHECK_SOURCE_MAP_BUDGET_MS = 30_000;

export const consoleErrors: Check = {
  id: "console-errors",
  // Tier omitted — derived from issue stages via tier_by_stage. The orchestrator
  // honors a tier returned on the result; if the check produces no issues
  // (PASS), tier defaults to P2 via the standard resolution path.
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg: ConsoleErrorsExpectation = manifest.expectations?.console_errors ?? {};
    if (cfg.enabled === false) {
      return emptyResult(consoleErrors.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const tierByStage: Required<ConsoleErrorsTierByStage> = {
      mount: cfg.tier_by_stage?.mount ?? DEFAULT_TIER_BY_STAGE.mount,
      interaction: cfg.tier_by_stage?.interaction ?? DEFAULT_TIER_BY_STAGE.interaction,
      warning: cfg.tier_by_stage?.warning ?? DEFAULT_TIER_BY_STAGE.warning,
    };
    const maxFrames = cfg.max_frames ?? DEFAULT_MAX_FRAMES;
    const sourceMapResolve = cfg.source_map_resolve !== false;
    const captureCrash = cfg.capture_renderer_crash !== false;
    const allowlist = cfg.allowlist ?? [];

    const sourceMapCache = createSourceMapCache();
    const deadlineMs = Date.now() + PER_CHECK_SOURCE_MAP_BUDGET_MS;

    const issues: Issue[] = [];
    const sidecarErrors: SidecarError[] = [];
    let suppressed = 0;

    try {
      for (const ev of ctx.consoleEvents) {
        if (!isErrorish(ev, captureCrash)) continue;

        // Suppressions + allowlist (both auditable; both required to have a reason).
        const sup = matchSuppression(manifest, consoleErrors.id, route, viewport, ev.text);
        if (sup.matched) {
          suppressed += 1;
          continue;
        }
        const allowMatch = matchAllowlist(allowlist, ev.text);
        if (allowMatch !== null) {
          ctx.logger.debug("console-errors.allowlisted", {
            route,
            viewport,
            pattern: allowMatch.pattern,
            reason: allowMatch.reason,
          });
          suppressed += 1;
          continue;
        }

        const stage = classifyStage(ev, ctx.firstInteractionAt);
        const rawFrames = parseStack(ev.stack);
        const frames: ResolvedFrame[] = sourceMapResolve
          ? await resolveFrames(rawFrames, maxFrames, sourceMapCache, { deadlineMs })
          : rawFrames.slice(0, maxFrames).map((f) => ({
              file: f.file,
              line: f.line,
              ...(f.column !== undefined ? { column: f.column } : {}),
              ...(f.function !== undefined ? { function: f.function } : {}),
              source_mapped: false,
            }));

        const issue: Issue = {
          route,
          viewport,
          message: ev.text,
          severity: stage === "warning" ? "warning" : "error",
          stage,
        };
        if (ctx.browser !== undefined) issue.browser = ctx.browser;
        if (ev.name !== undefined) issue.name = ev.name;
        if (frames.length > 0) {
          issue.stack = frames;
          const top = frames[0]!;
          const cols = top.column !== undefined ? `:${top.column}` : "";
          issue.location = `${top.file}:${top.line}${cols}`;
        }
        if (ev.stack !== undefined) issue.stack_raw = ev.stack;

        issues.push(issue);
        sidecarErrors.push({
          issue_index: issues.length - 1,
          timestamp_ms: ev.timestamp_ms,
          trace_seek_ms: ev.timestamp_ms,
          route,
          viewport,
          stage,
          kind: ev.kind,
          ...(ctx.browser !== undefined ? { browser: ctx.browser } : {}),
          ...(ev.name !== undefined ? { name: ev.name } : {}),
        });
      }
    } finally {
      await sourceMapCache.destroy();
    }

    // Worst tier across emitted issues. PASS results stay tier-undefined and
    // pick up the orchestrator's DEFAULT_TIER (P2) — no behavior change vs.
    // pre-v0.14 PASS shape. Issues without a stage (shouldn't happen, but defend)
    // are filtered out to keep the worst-of computation typesafe.
    const stagedTiers: Tier[] = issues
      .map((i) => (i.stage !== undefined ? tierByStage[i.stage] : undefined))
      .filter((t): t is Tier => t !== undefined);
    const resultTier = worstTier(stagedTiers);

    const sidecarPath =
      issues.length > 0 ? await writeSidecar(ctx.evidenceDir, route, viewport, sidecarErrors) : undefined;

    const duration = Math.round(performance.now() - start);
    const result = emptyResult(consoleErrors.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
    if (resultTier !== undefined) result.tier = resultTier;
    if (sidecarPath !== undefined) result.evidence.errors_sidecar = sidecarPath;
    if (sidecarErrors.length > 0) result.details = { errors: sidecarErrors };
    if (suppressed > 0) result.suppressed_issue_count = suppressed;
    return result;
  },
};

function isErrorish(ev: ConsoleEvent, captureCrash: boolean): boolean {
  if (ev.kind === "pageerror") return true;
  if (ev.kind === "crash") return captureCrash;
  if (ev.kind === "console") {
    return ev.type === "error" || ev.type === "warning";
  }
  return false;
}

function classifyStage(ev: ConsoleEvent, firstInteractionAt: number | null): IssueStage {
  // Crashes are catastrophic — treat as mount (worst tier) regardless of timing.
  if (ev.kind === "crash") return "mount";
  // console.warn / page warnings are always "warning" tier.
  if (ev.kind === "console" && ev.type === "warning") return "warning";
  // Otherwise: timestamp-based. Before any scripted interaction → mount.
  if (firstInteractionAt === null) return "mount";
  return ev.timestamp_ms < firstInteractionAt ? "mount" : "interaction";
}

type AllowlistEntry = NonNullable<ConsoleErrorsExpectation["allowlist"]>[number];

function matchAllowlist(allowlist: readonly AllowlistEntry[], text: string): AllowlistEntry | null {
  for (const entry of allowlist) {
    if (entry.expires !== undefined) {
      const exp = new Date(entry.expires + "T00:00:00Z").getTime();
      if (exp < Date.now()) continue; // entry expired; treat as if absent.
    }
    if (matchPattern(entry.pattern, text)) return entry;
  }
  return null;
}

function matchPattern(pattern: string, haystack: string): boolean {
  if (pattern.startsWith("/") && pattern.endsWith("/") && pattern.length > 2) {
    try {
      return new RegExp(pattern.slice(1, -1)).test(haystack);
    } catch {
      return false;
    }
  }
  return haystack.includes(pattern);
}

function worstTier(tiers: Tier[]): Tier | undefined {
  if (tiers.length === 0) return undefined;
  let worst = tiers[0]!;
  for (const t of tiers) {
    if (TIER_ORDER.indexOf(t) < TIER_ORDER.indexOf(worst)) worst = t;
  }
  return worst;
}

interface SidecarError {
  issue_index: number;
  timestamp_ms: number;
  trace_seek_ms: number;
  route: string;
  viewport: string;
  stage: IssueStage;
  kind: ConsoleEvent["kind"];
  browser?: string;
  name?: string;
}

async function writeSidecar(
  evidenceDir: string,
  route: string,
  viewport: string,
  errors: SidecarError[],
): Promise<string> {
  const dir = resolvePath(evidenceDir, "console-errors");
  await mkdir(dir, { recursive: true });
  const slug = (route === "/" ? "root" : route.replace(/^\//, "")).replace(/[^\w-]/g, "_");
  const path = resolvePath(dir, `${slug}-${viewport}.errors.json`);
  await writeFile(path, JSON.stringify({ errors }, null, 2), "utf8");
  return path;
}
