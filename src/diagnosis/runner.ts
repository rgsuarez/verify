import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";

import type { CheckResult, Report } from "../schemas.js";
import type { Logger } from "../util/logger.js";
import { readDiagnosisCache, writeDiagnosisCache } from "./cache.js";
import {
  buildPrompt,
  diagnosisFingerprint,
  parseDiagnosisOutput,
  type Diagnosis,
  type DiagnosisInput,
} from "./prompt.js";

export interface DiagnosisOptions {
  /** Absolute path to the `claude` CLI. Defaults to /opt/homebrew/bin/claude. */
  claudePath?: string;
  /** Model ID to pass to the CLI. Defaults to claude-opus-4-6 with 1M context. */
  model?: string;
  /** Concurrency cap (parallel Claude invocations). Default 3. */
  concurrency?: number;
  /** Per-run cap on diagnoses spawned (independent of cache hits). Default 10. */
  maxPerRun?: number;
  /** Cache TTL in days. Default 7. */
  cacheTtlDays?: number;
  /** Per-invocation timeout in ms. Default 60_000. */
  perCallTimeoutMs?: number;
  /** Skip entirely — called by --no-diagnose flag. */
  enabled?: boolean;
  /** Logger for the diagnosis subsystem. */
  logger?: Logger;
}

export interface DiagnosisResult {
  fingerprint: string;
  diagnosis: Diagnosis | null;
  source: "cache" | "fresh" | "skipped" | "error";
  error?: string;
}

export const DEFAULT_CLAUDE_PATH = "/opt/homebrew/bin/claude";
export const DEFAULT_MODEL = "claude-opus-4-6";

/**
 * Run diagnoses for a batch of failing checks. Bounded concurrency, hard
 * per-run cap, transparent caching. Never throws — failures for a single
 * diagnosis return `{ source: "error" }` and the run continues.
 *
 * Integration contract: returns a Map<checkId, DiagnosisResult>. The
 * orchestrator attaches `diagnosis` onto matching check results as the
 * final post-report-write step.
 */
export async function runDiagnoses(
  failingChecks: CheckResult[],
  context: {
    projectId: string;
    env: string;
    report: Report;
    priorReport: Report | null;
    stack: string;
    domSnippetByRoute?: Map<string, string>;
  },
  opts: DiagnosisOptions = {},
): Promise<Map<string, DiagnosisResult>> {
  const results = new Map<string, DiagnosisResult>();
  if (opts.enabled === false) return results;

  const claudePath = opts.claudePath ?? DEFAULT_CLAUDE_PATH;
  const model = opts.model ?? DEFAULT_MODEL;
  const maxPerRun = opts.maxPerRun ?? 10;
  const concurrency = opts.concurrency ?? 3;
  const ttlDays = opts.cacheTtlDays ?? 7;
  const perCallTimeoutMs = opts.perCallTimeoutMs ?? 60_000;
  const logger = opts.logger;

  // CLI presence check. If claude isn't installed the whole feature silently
  // disables with a warning — do not block the run over a missing binary.
  try {
    await access(claudePath, fsConstants.X_OK);
  } catch {
    logger?.warn("diagnosis.claude_cli_missing", { path: claudePath });
    for (const c of failingChecks) {
      const fp = diagnosisFingerprint(context.projectId, context.env, c);
      results.set(c.id, { fingerprint: fp, diagnosis: null, source: "skipped", error: "claude CLI not found" });
    }
    return results;
  }

  let freshSpawns = 0;
  const queue = [...failingChecks];

  async function processOne(check: CheckResult): Promise<void> {
    const fp = diagnosisFingerprint(context.projectId, context.env, check);
    const cached = await readDiagnosisCache(fp, ttlDays);
    if (cached !== null) {
      results.set(check.id, { fingerprint: fp, diagnosis: cached, source: "cache" });
      return;
    }
    if (freshSpawns >= maxPerRun) {
      results.set(check.id, {
        fingerprint: fp,
        diagnosis: null,
        source: "skipped",
        error: "per-run diagnosis cap reached",
      });
      return;
    }
    freshSpawns += 1;
    const input: DiagnosisInput = {
      projectId: context.projectId,
      env: context.env,
      check,
      report: context.report,
      priorReport: context.priorReport,
      stack: context.stack,
      ...(context.domSnippetByRoute?.get(check.issues[0]?.route ?? "") !== undefined
        ? { domSnippet: context.domSnippetByRoute.get(check.issues[0]!.route)! }
        : {}),
      ...(typeof check.evidence.trace === "string" ? { tracePath: check.evidence.trace } : {}),
    };
    const prompt = buildPrompt(input);
    try {
      const { result, cost_usd } = await invokeClaude({ claudePath, model, prompt, timeoutMs: perCallTimeoutMs });
      const diagnosis = parseDiagnosisOutput(result);
      if (diagnosis === null) {
        results.set(check.id, {
          fingerprint: fp,
          diagnosis: null,
          source: "error",
          error: "no JSON block in Claude output",
        });
        return;
      }
      diagnosis.model_version = model;
      diagnosis.generated_at = new Date().toISOString();
      diagnosis.cost_usd = cost_usd;
      // writeDiagnosisCache strips cost_usd before persistence — cost is
      // attribution data tied to THIS run, not a forensic property of the
      // diagnosis. Cache hits return a cost-free Diagnosis; the orchestrator
      // sums only fresh costs into summary.diagnosis_total_cost_usd.
      await writeDiagnosisCache(fp, diagnosis);
      results.set(check.id, { fingerprint: fp, diagnosis, source: "fresh" });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      logger?.warn("diagnosis.failed", { check_id: check.id, error: msg });
      results.set(check.id, { fingerprint: fp, diagnosis: null, source: "error", error: msg });
    }
  }

  // Bounded-concurrency worker pattern — N workers each pull from the queue.
  // Simpler than tracking active[] and side-effect-removing promises.
  //
  // Atomicity note: queue.shift() is safe across concurrent workers because
  // Node.js is single-threaded — each worker's synchronous block between
  // awaits cannot be interleaved with another worker's. The shift() + the
  // length check complete in one microtask before any other worker's await
  // resumes. Do not refactor to peek-then-remove — that would break the
  // guarantee.
  const workers: Array<Promise<void>> = [];
  for (let i = 0; i < concurrency; i += 1) {
    workers.push(
      (async () => {
        while (queue.length > 0) {
          const check = queue.shift();
          if (check === undefined) return;
          await processOne(check);
        }
      })(),
    );
  }
  await Promise.all(workers);

  return results;
}

interface InvokeOpts {
  claudePath: string;
  model: string;
  prompt: string;
  timeoutMs: number;
}

export interface InvokeResult {
  /** The assistant's response body (Markdown). Feeds parseDiagnosisOutput. */
  result: string;
  /** USD cost of this invocation. 0 if the CLI omitted total_cost_usd. */
  cost_usd: number;
}

/**
 * Shell out to `claude -p "<prompt>" --model <model> --output-format json`.
 *
 * Claude Code's `json` output mode emits a single JSON envelope on stdout
 * with `result` (the assistant's text) and `total_cost_usd` (USD spend
 * Anthropic billed for this turn). v0.17.1 switched from `text` to `json`
 * to capture cost — the alternative `stream-json` mode has an evolving
 * wire shape we deliberately avoid; one-shot `json` is stable.
 *
 * Validation is deliberately permissive — we treat any object with a
 * string `result` field as success, and silently default cost to 0 if
 * `total_cost_usd` is absent or non-numeric. Future Claude Code versions
 * may add fields; we don't reject for that.
 */
export const MAX_STDOUT_BYTES = 8 * 1024 * 1024;

function invokeClaude(opts: InvokeOpts): Promise<InvokeResult> {
  return new Promise<InvokeResult>((resolve, reject) => {
    const args = ["-p", opts.prompt, "--model", opts.model, "--output-format", "json"];
    const proc = spawn(opts.claudePath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let settled = false;
    const killTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGKILL");
      reject(new Error(`claude CLI timed out after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);
    proc.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        settled = true;
        clearTimeout(killTimer);
        proc.kill("SIGKILL");
        reject(new Error(`claude CLI exceeded ${MAX_STDOUT_BYTES}B stdout cap (got ${stdoutBytes}B)`));
        return;
      }
      stdout += chunk.toString("utf8");
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      reject(err);
    });
    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (code !== 0) {
        reject(new Error(`claude CLI exit ${code ?? "?"}: ${stderr.slice(0, 500)}`));
        return;
      }
      let envelope: unknown;
      try {
        envelope = JSON.parse(stdout);
      } catch {
        reject(new Error(`claude CLI returned non-JSON envelope: ${stdout.slice(0, 500)}`));
        return;
      }
      if (typeof envelope !== "object" || envelope === null) {
        reject(new Error(`claude CLI envelope was not a JSON object: ${stdout.slice(0, 500)}`));
        return;
      }
      const obj = envelope as Record<string, unknown>;
      if (obj["is_error"] === true) {
        const detail = typeof obj["result"] === "string" ? obj["result"].slice(0, 500) : stdout.slice(0, 500);
        reject(new Error(`claude CLI reported is_error=true: ${detail}`));
        return;
      }
      const resultText = obj["result"];
      if (typeof resultText !== "string") {
        reject(new Error(`claude CLI envelope missing string 'result': ${stdout.slice(0, 500)}`));
        return;
      }
      const totalCost = obj["total_cost_usd"];
      const cost_usd = typeof totalCost === "number" && Number.isFinite(totalCost) && totalCost >= 0 ? totalCost : 0;
      resolve({ result: resultText, cost_usd });
    });
  });
}
