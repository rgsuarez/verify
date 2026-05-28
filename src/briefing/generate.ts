import type { Diagnosis, DiffSummary, Issue, Report, Tier } from "../schemas.js";
import { TIER_ORDER } from "../schemas.js";

export type BriefingFormat = "markdown" | "html" | "agent-prompt";

export interface BriefingOptions {
  format?: BriefingFormat;
  /**
   * Stack identifier used to pick framework-specific fix templates
   * (filled in by B#4). When omitted, templates fall back to generic.
   */
  stack?: string;
  /**
   * Timestamp to stamp on each finding, reflecting when the finding was
   * last independently verified. Defaults to report.ended_at — i.e. the
   * findings are as fresh as the report itself. `verify recheck` bumps
   * this per-finding to re-verified-now time.
   */
  verifiedAt?: string;
  /**
   * Per-check reverification results produced by `verify briefing --reverify`.
   * When a check id appears here, the briefing:
   *   - uses `verifiedAt` for that check's finding(s)
   *   - if `resolved === true`, renders the finding group under "Resolved
   *     by recheck" instead of as an active finding
   */
  reverified?: Record<string, { verifiedAt: string; resolved: boolean }>;
  /** Inject framework-specific fix body for a given (finding_id, stack). */
  fixTemplateResolver?: (findingId: string, stack: string) => string | null;
}

export interface Finding {
  id: string;
  check_id: string;
  tier: Tier;
  title: string;
  diff_status?: Issue["diff_status"];
  affected_routes: string[];
  affected_viewports: Array<"desktop" | "mobile">;
  sample_message: string;
  issue_count: number;
  evidence: Record<string, string>;
  verified_at: string;
  resolved_by_recheck?: boolean;
  /** AI diagnosis attached to the underlying check result, if present. Advisory only. */
  diagnosis?: Diagnosis;
}

/**
 * Render a human-readable briefing from a report. Pure function — no I/O.
 * Agents receive structured JSON (the report itself); humans and UI
 * surfaces that need narrative prose receive this briefing.
 */
export function renderBriefing(report: Report, opts: BriefingOptions = {}): string {
  const format = opts.format ?? "markdown";
  const defaultVerifiedAt = opts.verifiedAt ?? report.ended_at;
  const allFindings = extractFindings(report, defaultVerifiedAt).map((f) => {
    const rv = opts.reverified?.[f.check_id];
    if (rv === undefined) return f;
    return { ...f, verified_at: rv.verifiedAt, resolved_by_recheck: rv.resolved };
  });
  // Split into still-active findings vs. resolved-by-recheck (which render
  // under a separate "Resolved by recheck" section, not as active findings).
  const activeFindings = allFindings.filter((f) => f.resolved_by_recheck !== true);
  const resolvedByRecheck = allFindings.filter((f) => f.resolved_by_recheck === true);
  const byTier = groupByTier(activeFindings);
  const stack = opts.stack ?? "generic";
  const resolver = opts.fixTemplateResolver ?? defaultFixResolver;

  if (format === "markdown")
    return renderMarkdown(report, byTier, activeFindings.length, stack, resolver, resolvedByRecheck);
  if (format === "agent-prompt") return renderAgentPrompt(report, byTier, activeFindings.length, resolvedByRecheck);
  if (format === "html") return renderHtml(report, byTier);
  throw new Error(`unknown briefing format: ${format as string}`);
}

export function extractFindings(report: Report, verifiedAt: string): Finding[] {
  const findings: Finding[] = [];
  for (const check of report.checks) {
    if (check.status !== "FAIL") continue;
    if (check.issues.length === 0) continue;
    const routes = Array.from(new Set(check.issues.map((i) => i.route))).sort();
    const viewports = Array.from(
      new Set(check.issues.map((i) => i.viewport).filter((v): v is "desktop" | "mobile" => v !== undefined)),
    ).sort();
    const diffStatuses = new Set(check.issues.map((i) => i.diff_status));
    const primaryDiff: Issue["diff_status"] = diffStatuses.has("REGRESSED")
      ? "REGRESSED"
      : diffStatuses.has("NEW")
        ? "NEW"
        : diffStatuses.has("PERSISTING")
          ? "PERSISTING"
          : undefined;
    const id = routes.length === 1 ? `${check.id}:${routes[0]!.replace(/\//g, "_") || "root"}` : check.id;
    findings.push({
      id,
      check_id: check.id,
      tier: check.tier ?? "P2",
      title: titleFor(check.id, check.issues[0]!.message),
      ...(primaryDiff !== undefined ? { diff_status: primaryDiff } : {}),
      affected_routes: routes,
      affected_viewports: viewports,
      sample_message: check.issues[0]!.message,
      issue_count: check.issues.length,
      evidence: check.evidence,
      verified_at: verifiedAt,
      ...(check.diagnosis !== undefined ? { diagnosis: check.diagnosis } : {}),
    });
  }
  return findings;
}

function groupByTier(findings: Finding[]): Map<Tier, Finding[]> {
  const groups = new Map<Tier, Finding[]>();
  for (const t of TIER_ORDER) groups.set(t, []);
  for (const f of findings) groups.get(f.tier)!.push(f);
  return groups;
}

const TIER_LABELS: Record<Tier, string> = {
  P0: "P0 — Revenue blocker",
  P1: "P1 — Crawl / tracking / index blocker",
  P2: "P2 — SEO compound loss",
  P3: "P3 — Hygiene",
  P4: "P4 — Cosmetic",
};

function titleFor(checkId: string, sampleMessage: string): string {
  const titles: Record<string, string> = {
    "console-errors": "JavaScript console errors on rendered page",
    "network-errors": "Same-origin or main-document request failures",
    "resource-404": "Missing static assets (404)",
    "mixed-content": "HTTP requests on HTTPS page",
    "csp-violations": "Content Security Policy violations",
    "ga4-firing": "GA4 measurement tag not firing as expected",
    "google-ads-firing": "Google Ads conversion tag not firing",
    "forbidden-text": "Forbidden text pattern found in rendered DOM",
    "required-text": "Required brand/compliance text missing from DOM",
    "unrendered-tokens": "Unrendered template tokens leaking into visible text",
    "seo-meta": "SEO metadata incomplete or malformed",
    "canonical-host": "Canonical URL missing or wrong host",
    "robots-sitemap": "robots.txt or sitemap.xml issue",
    "broken-links": "Broken same-origin links",
    lighthouse: "Lighthouse performance / a11y / SEO budget exceeded",
    "visual-regression": "Visual regression against committed baseline",
    "form-submission": "Form submission flow broken",
    "auth-flow": "Authenticated flow failure",
    "cache-headers": "Static-asset Cache-Control policy issue",
    "cors-config": "Cross-origin request policy misconfigured",
    "third-party-resilience": "Site has hard runtime dependency on a third-party script",
    "dependency-cve": "Known vulnerability in production dependency",
    "stripe-checkout-test": "Stripe checkout broken (test-mode E2E)",
    "stripe-checkout-live": "Stripe checkout broken (LIVE charge + refund E2E)",
  };
  return titles[checkId] ?? `${checkId}: ${sampleMessage.slice(0, 80)}`;
}

function defaultFixResolver(): string | null {
  return null;
}

function renderMarkdown(
  report: Report,
  byTier: Map<Tier, Finding[]>,
  findingCount: number,
  stack: string,
  resolver: (findingId: string, stack: string) => string | null,
  resolvedByRecheck: Finding[] = [],
): string {
  const lines: string[] = [];
  // Coherence contract (v0.11.1+): one glyph per status.
  const statusGlyph =
    report.status === "PASS"
      ? "✓"
      : report.status === "PASS_WITH_WARNINGS"
        ? "⚠"
        : report.status === "FAIL"
          ? "✗"
          : "!";
  lines.push(`# verify briefing — ${report.project_id} / ${report.env}`);
  lines.push("");
  lines.push(
    `**Status:** ${statusGlyph} **${report.status}** · **Run:** \`${report.started_at}\` · **Duration:** ${report.duration_ms}ms`,
  );
  if (report.summary.tolerated_warnings !== undefined && report.summary.tolerated_warnings > 0) {
    lines.push(
      `**Tolerated warnings:** ${report.summary.tolerated_warnings} FAIL${
        report.summary.tolerated_warnings === 1 ? "" : "s"
      } below \`--fail-on-tier\` (consumer gate passed; details below).`,
    );
  }
  if (report.runner_host !== undefined)
    lines.push(`**Host:** \`${report.runner_host}\` · **verify:** \`${report.verify_version ?? "unknown"}\``);
  lines.push("");
  lines.push(
    `**Summary:** ${report.summary.checks_passed} pass / ${report.summary.checks_failed} fail / ${report.summary.checks_skipped} skip (${report.summary.checks_run} checks across ${report.summary.routes_checked} routes × ${report.summary.viewports_checked} viewports).`,
  );
  const tierSummary = renderTierSummaryLine(report.summary.failed_by_tier);
  if (tierSummary !== null) lines.push(`**Tier breakdown:** ${tierSummary}`);
  const diffLine = renderDiffSummaryLine(report.diff);
  if (diffLine !== null) lines.push(`**Diff:** ${diffLine}`);
  lines.push("");

  if (findingCount === 0) {
    lines.push("## No findings");
    lines.push("");
    lines.push("Every check passed or skipped legitimately. Nothing to do.");
    if (report.diff !== undefined && report.diff.resolved > 0) {
      lines.push("");
      lines.push(
        `🎉 **${report.diff.resolved} finding${report.diff.resolved === 1 ? "" : "s"} resolved since last run.**`,
      );
    }
    if (resolvedByRecheck.length > 0) {
      lines.push("");
      lines.push(`## ✅ Resolved by recheck — ${resolvedByRecheck.length}`);
      lines.push("");
      for (const f of resolvedByRecheck) {
        lines.push(`- ✅ \`${f.check_id}\` — ${f.title}  _(re-verified at \`${f.verified_at}\`)_`);
      }
    }
    lines.push("");
    return lines.join("\n");
  }

  lines.push("---");
  lines.push("");
  lines.push("## Findings");
  lines.push("");

  for (const tier of TIER_ORDER) {
    const group = byTier.get(tier) ?? [];
    if (group.length === 0) continue;
    lines.push(`### ${TIER_LABELS[tier]} — ${group.length} finding${group.length === 1 ? "" : "s"}`);
    lines.push("");
    for (const f of group) {
      lines.push(renderFindingMarkdown(f, stack, resolver));
      lines.push("");
    }
  }

  if (resolvedByRecheck.length > 0) {
    lines.push("---");
    lines.push("");
    lines.push(`## ✅ Resolved by recheck — ${resolvedByRecheck.length}`);
    lines.push("");
    for (const f of resolvedByRecheck) {
      lines.push(`- ✅ \`${f.check_id}\` — ${f.title}  _(re-verified at \`${f.verified_at}\`)_`);
    }
    lines.push("");
  }
  if (report.diff !== undefined && report.diff.resolved_issues.length > 0) {
    lines.push("---");
    lines.push("");
    lines.push(`## Resolved since last run — ${report.diff.resolved_issues.length}`);
    lines.push("");
    for (const ri of report.diff.resolved_issues) {
      const viewport = ri.viewport !== undefined ? ` / ${ri.viewport}` : "";
      lines.push(`- ✅ \`${ri.route}${viewport}\`: ${ri.message}`);
    }
    lines.push("");
  }

  lines.push("---");
  lines.push("");
  lines.push(
    `*Generated from \`${report.artifacts_dir}/report.json\` · schema v${report.version} · stack hint: \`${stack}\`.*`,
  );
  lines.push("");
  return lines.join("\n");
}

function renderFindingMarkdown(
  f: Finding,
  stack: string,
  resolver: (findingId: string, stack: string) => string | null,
): string {
  const diffBadge =
    f.diff_status === "REGRESSED"
      ? " 🚨 **REGRESSED**"
      : f.diff_status === "NEW"
        ? " 🆕 NEW"
        : f.diff_status === "PERSISTING"
          ? " ⏳ PERSISTING"
          : "";
  const viewportBadge = f.affected_viewports.length > 0 ? ` · viewports: ${f.affected_viewports.join(", ")}` : "";
  const routesList = f.affected_routes.map((r) => `\`${r}\``).join(", ");
  const evidenceKeys = Object.keys(f.evidence);
  const evidenceBlock =
    evidenceKeys.length > 0
      ? `\n**Evidence:** ${evidenceKeys.map((k) => `[${k}](${f.evidence[k]!})`).join(" · ")}`
      : "";
  // Playwright trace is the single highest-value debug artifact — replay every
  // DOM mutation, network request, and console message. Surface it explicitly
  // with the exact command to open locally PLUS a link to the hosted viewer
  // (users drag-and-drop the zip into it).
  const tracePath = f.evidence["trace"];
  const traceBlock =
    tracePath !== undefined
      ? `\n**Replay:** \`npx playwright show-trace ${tracePath}\`  ·  [hosted viewer](https://trace.playwright.dev/)`
      : "";

  const fix = resolver(f.check_id, stack);
  const fixBlock =
    fix !== null
      ? `\n\n**Fix (${stack}):**\n\n${fix.trim()}`
      : `\n\n**Fix:** Framework-specific template not yet available for \`${stack}\`. See \`docs/PLAYBOOKS.md\` for prose guidance.`;

  const diagnosisBlock = f.diagnosis !== undefined ? `\n\n${renderDiagnosisBlock(f.diagnosis)}` : "";

  return `
#### \`${f.id}\`${diffBadge}

**${f.title}** · tier: \`${f.tier}\` · ${f.issue_count} issue${f.issue_count === 1 ? "" : "s"}${viewportBadge}
**Routes:** ${routesList}
**Verified at:** \`${f.verified_at}\`

> ${f.sample_message}${evidenceBlock}${traceBlock}${diagnosisBlock}${fixBlock}
`.trim();
}

function renderDiagnosisBlock(d: Diagnosis): string {
  const confidenceGlyph = d.confidence === "high" ? "🟢" : d.confidence === "medium" ? "🟡" : "⚪";
  const header = `**🧠 AI Diagnosis · ${confidenceGlyph} ${d.confidence} confidence**`;
  const lines = [header, "", d.root_cause, "", `**Suggested fix:** ${d.suggested_fix}`];
  if (d.likely_file_paths.length > 0) {
    lines.push("");
    lines.push(`**Likely files:** ${d.likely_file_paths.map((p) => `\`${p}\``).join(", ")}`);
  }
  if (d.notes !== undefined && d.notes.length > 0) {
    lines.push("");
    lines.push(`_Notes: ${d.notes}_`);
  }
  return lines.join("\n");
}

function renderTierSummaryLine(ft: Report["summary"]["failed_by_tier"]): string | null {
  if (ft === undefined) return null;
  const parts: string[] = [];
  for (const t of TIER_ORDER) if (ft[t] > 0) parts.push(`${t}: ${ft[t]}`);
  return parts.length === 0 ? null : parts.join(" · ");
}

function renderDiffSummaryLine(d: DiffSummary | undefined): string | null {
  if (d === undefined || d.against_run === null) return null;
  const parts: string[] = [];
  if (d.regressed > 0) parts.push(`**REGRESSED: ${d.regressed}**`);
  if (d.new > 0) parts.push(`new: ${d.new}`);
  if (d.persisting > 0) parts.push(`persisting: ${d.persisting}`);
  if (d.resolved > 0) parts.push(`resolved: ${d.resolved}`);
  if (parts.length === 0) return "no change since last run";
  return parts.join(" · ") + ` (against \`${d.against_run}\`)`;
}

function renderAgentPrompt(
  report: Report,
  byTier: Map<Tier, Finding[]>,
  findingCount: number,
  resolvedByRecheck: Finding[] = [],
): string {
  // Prompt shape: terse structured brief for an implementing agent.
  // Emphasizes actionability — no decoration, fenced for direct paste.
  const lines: string[] = [];
  lines.push(`verify run for ${report.project_id}/${report.env} at ${report.started_at}`);
  lines.push(`status=${report.status} pass=${report.summary.checks_passed} fail=${report.summary.checks_failed}`);
  if (findingCount === 0) {
    lines.push("findings=0 — all checks green or legitimately skipped");
    if (resolvedByRecheck.length > 0) {
      lines.push(`resolved_by_recheck=${resolvedByRecheck.length}`);
      for (const f of resolvedByRecheck) {
        lines.push(`- ${f.id} (re-verified ${f.verified_at})`);
      }
    }
    return lines.join("\n") + "\n";
  }
  if (resolvedByRecheck.length > 0) {
    lines.push(`resolved_by_recheck=${resolvedByRecheck.length}`);
    for (const f of resolvedByRecheck) {
      lines.push(`- ${f.id} (re-verified ${f.verified_at})`);
    }
    lines.push("");
  }
  lines.push(`findings=${findingCount} — in priority order:`);
  lines.push("");
  for (const tier of TIER_ORDER) {
    const group = byTier.get(tier) ?? [];
    for (const f of group) {
      const diff = f.diff_status !== undefined ? ` [${f.diff_status}]` : "";
      lines.push(`- ${f.id}${diff}`);
      lines.push(`  tier: ${f.tier}`);
      lines.push(`  title: ${f.title}`);
      lines.push(`  routes: ${f.affected_routes.join(", ")}`);
      if (f.affected_viewports.length > 0) lines.push(`  viewports: ${f.affected_viewports.join(", ")}`);
      lines.push(`  sample: ${f.sample_message}`);
      lines.push(`  verified_at: ${f.verified_at}`);
      lines.push("");
    }
  }
  return lines.join("\n");
}

function renderHtml(report: Report, byTier: Map<Tier, Finding[]>): string {
  // Minimal HTML — defer rich styling; consumers can apply their own.
  const rows: string[] = [];
  for (const tier of TIER_ORDER) {
    for (const f of byTier.get(tier) ?? []) {
      rows.push(
        `<tr><td><code>${escapeHtml(f.id)}</code></td><td>${f.tier}</td><td>${f.diff_status ?? ""}</td><td>${f.issue_count}</td><td>${escapeHtml(f.title)}</td></tr>`,
      );
    }
  }
  return `<!doctype html><meta charset="utf-8"><title>verify ${escapeHtml(report.project_id)}/${escapeHtml(
    report.env,
  )}</title><h1>verify briefing — ${escapeHtml(report.project_id)}/${escapeHtml(report.env)}</h1><p><strong>Status:</strong> ${
    report.status
  }</p><table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>id</th><th>tier</th><th>diff</th><th>count</th><th>title</th></tr></thead><tbody>${rows.join(
    "",
  )}</tbody></table>\n`;
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" })[c]!);
}
