import type { CheckResult, Report } from "../schemas.js";

export function computeFingerprint(params: { project_id: string; env: string; checks: CheckResult[] }): string {
  const failed = params.checks
    .filter((c) => c.status === "FAIL")
    .map((c) => c.id)
    .sort();
  return `verify:${params.project_id}:${params.env}:${failed.join(",")}`;
}

export function fingerprintForReport(report: Pick<Report, "project_id" | "env" | "checks">): string {
  return computeFingerprint({ project_id: report.project_id, env: report.env, checks: report.checks });
}
