export { runOnce } from "./runner/orchestrator.js";
export type { RunOptions, RunOutcome } from "./runner/orchestrator.js";
export type {
  Manifest,
  Report,
  CheckResult,
  CheckStatus,
  RunStatus,
  DiffStatus,
  DiffSummary,
  Issue,
  Suppression,
  Summary,
  Tier,
  Viewport,
} from "./schemas.js";
export { ManifestSchema, ReportSchema, TIER_ORDER, tierAtLeast } from "./schemas.js";
export { computeFingerprint } from "./runner/fingerprint.js";
export { ALL_CHECKS, getCheckById } from "./checks/registry.js";
export type { Check, CheckContext } from "./checks/types.js";
