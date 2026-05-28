import { createHash } from "node:crypto";

import type { CheckResult, DiffStatus, DiffSummary, Issue, Report } from "../schemas.js";

/**
 * Identity key for a finding. Same tuple across runs → same issue.
 *
 * Intentionally strict: message is hashed verbatim (no normalization).
 * If a check's message text includes a volatile substring (timestamps,
 * request IDs), the check itself should strip it before emitting the
 * Issue. Normalizing here would hide real message drift.
 */
export function issueIdentity(checkId: string, issue: Issue): string {
  const viewport = issue.viewport ?? "any";
  const input = `${checkId}\x00${issue.route}\x00${viewport}\x00${issue.message}`;
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

/**
 * Compute per-finding diff against a previous report.
 *
 * Mutates `currentChecks` to stamp each issue with a `diff_status` field.
 * Returns the DiffSummary to attach to the report.
 *
 * Rules:
 *   NEW         — identity not in prev
 *   PERSISTING  — identity in both
 *   RESOLVED    — in prev, not in current (synthesized into resolved_issues)
 *   REGRESSED   — NEW issue on a check that was PASS in the prev run
 *                 (semantically: this check started failing as of this run)
 *
 * A check that was FAIL in prev and is still FAIL now but with different
 * specific issues gets NEW issues (the new messages) + RESOLVED issues
 * (the old messages) — never REGRESSED, because the check itself was
 * already failing.
 */
export function computeDiff(currentChecks: CheckResult[], prev: Report | null): DiffSummary {
  if (prev === null) {
    return { against_run: null, new: 0, persisting: 0, resolved: 0, regressed: 0, resolved_issues: [] };
  }

  // Index prev issues by identity, along with the prev check's status so we
  // can decide NEW-vs-REGRESSED on a per-check basis.
  const prevIssueMap = new Map<string, Issue>();
  const prevCheckStatus = new Map<string, CheckResult["status"]>();
  for (const c of prev.checks) {
    prevCheckStatus.set(c.id, c.status);
    for (const i of c.issues) {
      prevIssueMap.set(issueIdentity(c.id, i), i);
    }
  }

  const currentIdentities = new Set<string>();
  let newCount = 0;
  let persisting = 0;
  let regressed = 0;

  for (const c of currentChecks) {
    const prevStatus = prevCheckStatus.get(c.id);
    for (const i of c.issues) {
      const id = issueIdentity(c.id, i);
      currentIdentities.add(id);
      if (prevIssueMap.has(id)) {
        i.diff_status = "PERSISTING";
        persisting += 1;
      } else if (prevStatus === "PASS") {
        i.diff_status = "REGRESSED";
        regressed += 1;
        newCount += 1;
      } else {
        i.diff_status = "NEW";
        newCount += 1;
      }
    }
  }

  const resolvedIssues: Issue[] = [];
  for (const [id, issue] of prevIssueMap.entries()) {
    if (currentIdentities.has(id)) continue;
    resolvedIssues.push({ ...issue, diff_status: "RESOLVED" satisfies DiffStatus });
  }

  return {
    against_run: prev.started_at,
    new: newCount,
    persisting,
    resolved: resolvedIssues.length,
    regressed,
    resolved_issues: resolvedIssues,
  };
}
