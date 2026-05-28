#!/usr/bin/env node
import { readFile, writeFile, access } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runOnce } from "./runner/orchestrator.js";
import type { DiffSummary, Report } from "./schemas.js";
import { createLogger } from "./util/logger.js";

const __here = dirname(fileURLToPath(import.meta.url));

type ParsedArgs = {
  command: string;
  positional: string[];
  flags: Map<string, string | boolean>;
};

function parseArgs(argv: string[]): ParsedArgs {
  const [command = "help", ...rest] = argv;
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i]!;
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, true);
      }
    } else {
      positional.push(tok);
    }
  }
  return { command, positional, flags };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  switch (args.command) {
    case "run":
      return await cmdRun(args);
    case "init":
      return await cmdInit(args);
    case "diff":
      return await cmdDiff(args);
    case "briefing":
      return await cmdBriefing(args);
    case "recheck":
      return await cmdRecheck(args);
    case "schema":
      return await cmdSchema(args);
    case "fleet":
      return await cmdFleet(args);
    case "mcp":
      return await cmdMcp();
    case "doctor":
      return await cmdDoctor(args);
    case "adopt":
      return await cmdAdopt(args);
    case "help":
    case "-h":
    case "--help":
      printHelp();
      return 0;
    case "--version":
    case "-v": {
      const pkg = JSON.parse(await readFile(resolve(__here, "..", "package.json"), "utf8")) as { version: string };
      process.stdout.write(pkg.version + "\n");
      return 0;
    }
    default:
      process.stderr.write(`unknown command: ${args.command}\n`);
      printHelp();
      return 2;
  }
}

function printHelp(): void {
  process.stdout.write(`
verify — portfolio-wide post-deployment web QA/QC runner

USAGE
  verify <command> [options]

COMMANDS
  init [--with-ci]             scaffold .verify.json in cwd (non-destructive)
    --with-ci                  also drop .github/workflows/verify.yml (if repo
                               uses GitHub Actions). Non-destructive.
  doctor                       diagnose local verify setup — node/playwright/
                               claude/~/.verify/ perms. Exit 0/1/2.
  adopt                        scan REGISTRY.json, scaffold .verify.json +
                               workflow per web-surface project. Interactive
                               by default (Y/n per candidate).
    --auto                     skip prompts; commit all proposed writes
    --dry-run                  preview without writing
    --project ID               restrict to one app_id
    --registry PATH            override REGISTRY.json path
  run [--env=prod]             execute checks against the declared env
    --manifest PATH            override manifest path (default: ./.verify.json)
    --dry-run                  validate manifest + reachability, no checks
    --junit PATH               write JUnit XML to PATH
    --checks id1,id2           run only the listed check ids (comma-separated)
    --fail-on-tier P0-P4       exit 1 only when a FAIL's tier is at or above
                               this severity (P0=most severe). Default: any FAIL → exit 1.
    --no-cachebust             disable the ?_verify=<runId> query param on
                               main-document URLs. Default: enabled, bypasses CDN caches.
    --baseline-update          capture/overwrite visual-regression baselines
                               (equivalent to VERIFY_BASELINE_UPDATE=1)
    --allow-live-payments      authorize stripe-checkout-live to make a real
                               charge + immediate refund. OFF by default;
                               must be passed explicitly per-invocation.
  diff RUN_A RUN_B             structural diff between two runs (by timestamp dir)
  briefing [--format ...]      generate markdown/html/agent-prompt briefing
    --from-run PATH            explicit report.json (default: runs/<project>/latest/report.json)
    --format FORMAT            markdown (default) | html | agent-prompt
    --output PATH              write to file (default: stdout)
    --project ID               explicit project_id (default: inferred from ./.verify.json)
    --reverify                 re-probe each FAILed check before rendering
    --reverify-if-older-than D  conditional reverify when report.ended_at is older (e.g., 1h, 30m)
  recheck --finding ID         re-run only the named finding (check + scoped routes)
    --env ENV                  environment from manifest (default: same as last run)
  schema NAME                  print the published JSON Schema (manifest|report|suppressions)
  schema check FILE            validate FILE against the appropriate schema (auto-detected)
    --against NAME             explicit schema name (manifest|report|suppressions)
  fleet                        portfolio dashboard aggregated from ~/.verify/events.jsonl
    --project ID               filter to one project_id
    --since DURATION           limit to events newer than DURATION (e.g., 7d, 24h, 30m)
    --format table|json        default: table
    --trend                    emit JSON time-series from the SQLite history store (default 30d)
    --coverage                 report portfolio adoption: manifest + workflow
                               + recent PASS per REGISTRY web-surface project.
                               Exit 1 if coverage < 90%.
  mcp                          start stdio MCP server (4 tools: verify_run,
                               verify_get_latest_report, verify_list_runs,
                               verify_update_baselines)

EXIT CODES (coherence contract: exit code ↔ report.status)
  0 PASS                  — all checks green
  0 PASS_WITH_WARNINGS    — FAILs exist but all below --fail-on-tier (tolerated)
  1 FAIL                  — at least one blocking check failed
  2 ERROR                 — verify itself could not complete

DOCS
  README.md — 5-min consumer onboarding
  CLAUDE.md — agent operating guide
  docs/PLAYBOOKS.md — per-site-type manifest cookbooks
  schemas/manifest.schema.json — contract (v1 frozen)
  schemas/report.schema.json — wire protocol (v1 frozen)
`);
}

const VALID_TIERS = ["P0", "P1", "P2", "P3", "P4"] as const;
type TierFlag = (typeof VALID_TIERS)[number];

async function cmdRun(args: ParsedArgs): Promise<number> {
  const env = (args.flags.get("env") as string | undefined) ?? "prod";
  const positionalTarget = args.positional[0];
  const isUrl = positionalTarget !== undefined && /^https?:\/\//i.test(positionalTarget);
  let manifestPath: string;
  if (isUrl) {
    const { tmpdir } = await import("node:os");
    const { randomBytes } = await import("node:crypto");
    manifestPath = join(tmpdir(), `verify-synth-${randomBytes(6).toString("hex")}.json`);
    const synth = {
      version: "1",
      project_id: "smoke",
      envs: { [env]: { base_url: positionalTarget } },
      routes: ["/"],
      viewports: ["desktop", "mobile"],
    };
    await writeFile(manifestPath, JSON.stringify(synth, null, 2) + "\n");
    process.stdout.write(`(zero-config: synthesized manifest at ${manifestPath} → ${positionalTarget})\n`);
  } else {
    manifestPath = (args.flags.get("manifest") as string | undefined) ?? resolve(process.cwd(), ".verify.json");
  }
  const dryRun = args.flags.get("dry-run") === true;
  const noCachebust = args.flags.get("no-cachebust") === true;
  const baselineUpdate = args.flags.get("baseline-update") === true;
  const allowLivePayments = args.flags.get("allow-live-payments") === true;
  const junitPath = args.flags.get("junit") as string | undefined;
  const checksList = args.flags.get("checks") as string | undefined;
  const failOnTierRaw = args.flags.get("fail-on-tier") as string | undefined;

  if (baselineUpdate) {
    // visual-regression.ts reads this env var directly. The CLI flag is the
    // ergonomic form; the env var stays supported for scripted/CI workflows.
    process.env["VERIFY_BASELINE_UPDATE"] = "1";
  }

  let failOnTier: TierFlag | undefined;
  if (failOnTierRaw !== undefined) {
    if (!(VALID_TIERS as readonly string[]).includes(failOnTierRaw)) {
      process.stderr.write(`--fail-on-tier must be one of ${VALID_TIERS.join(", ")} (got: ${failOnTierRaw})\n`);
      return 2;
    }
    failOnTier = failOnTierRaw as TierFlag;
  }

  const logger = createLogger();

  if (!(await fileExists(manifestPath))) {
    process.stderr.write(`manifest not found: ${manifestPath}\n`);
    return 2;
  }

  if (dryRun) {
    try {
      JSON.parse(await readFile(manifestPath, "utf8"));
      process.stdout.write(
        `✓ ${manifestPath} is valid JSON (dry-run: schema + reachability checks not yet exhaustive)\n`,
      );
      return 0;
    } catch (e: unknown) {
      process.stderr.write(`✗ manifest invalid JSON: ${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
  }

  const outcome = await runOnce({
    manifestPath,
    env,
    projectRoot: process.cwd(),
    ...(checksList !== undefined ? { checksToRun: checksList.split(",").map((s) => s.trim()) } : {}),
    ...(failOnTier !== undefined ? { failOnTier } : {}),
    ...(noCachebust ? { cachebust: false } : {}),
    ...(allowLivePayments ? { allowLivePayments: true } : {}),
    logger,
  });

  printRunSummary(outcome.report);

  if (junitPath !== undefined) {
    await writeFile(junitPath, renderJunit(outcome.report), "utf8");
  }

  return outcome.exitCode;
}

async function cmdAdopt(args: ParsedArgs): Promise<number> {
  const { runAdopt } = await import("./cli-commands/adopt.js");
  try {
    const report = await runAdopt({
      auto: args.flags.has("auto"),
      dryRun: args.flags.has("dry-run"),
      ...(args.flags.get("project") !== undefined ? { onlyProject: String(args.flags.get("project")) } : {}),
      ...(args.flags.get("registry") !== undefined ? { registryPath: String(args.flags.get("registry")) } : {}),
    });
    // Exit 0 when all considered candidates ended adopted or already-adopted; 1 if any were skipped.
    const anySkipped = report.outcomes.some(
      (o) =>
        o.manifest_action === "skipped" || o.workflow_action === "skipped" || o.workflow_action === "no-workflows-dir",
    );
    return anySkipped ? 1 : 0;
  } catch (e: unknown) {
    process.stderr.write(`adopt failed: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

async function cmdDoctor(args: ParsedArgs): Promise<number> {
  const { runDoctor, renderDoctorReport } = await import("./cli-commands/doctor.js");
  const pkg = JSON.parse(await readFile(resolve(__here, "..", "package.json"), "utf8")) as { version: string };
  const report = await runDoctor({
    version: pkg.version,
    projectRoot: process.cwd(),
  });
  if (args.flags.get("format") === "json") {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(renderDoctorReport(report));
  }
  if (report.overall === "error") return 2;
  if (report.overall === "warn") return 1;
  return 0;
}

async function cmdInit(args: ParsedArgs): Promise<number> {
  const target = resolve(process.cwd(), ".verify.json");
  const manifestExisted = await fileExists(target);
  if (!manifestExisted) {
    const stub = {
      version: "1",
      project_id: "REPLACE_ME",
      envs: { prod: { base_url: "https://REPLACE_ME.example.com" } },
      routes: ["/"],
      viewports: ["desktop", "mobile"],
    };
    await writeFile(target, JSON.stringify(stub, null, 2) + "\n", "utf8");
    process.stdout.write(`✓ created ${target}\n`);
    process.stdout.write(`  next: edit project_id, envs.prod.base_url, routes — then 'verify run --env prod'\n`);
  } else {
    process.stdout.write(`· ${target} exists — leaving manifest untouched\n`);
  }

  // --with-ci: drop .github/workflows/verify.yml if the repo uses GitHub
  // Actions and doesn't already have it. Non-destructive.
  if (args.flags.has("with-ci")) {
    const ciResult = await installGitHubActionsWorkflow(process.cwd());
    switch (ciResult.outcome) {
      case "written":
        process.stdout.write(`✓ installed ${ciResult.path}\n`);
        process.stdout.write(
          `  next: commit the workflow; configure environment secrets per your manifest's \${ENV_VAR} fields\n`,
        );
        break;
      case "already-present":
        process.stdout.write(`· ${ciResult.path} already exists — leaving workflow untouched\n`);
        break;
      case "no-workflows-dir":
        process.stderr.write(`! .github/workflows/ not found in ${ciResult.path} — skipping CI install\n`);
        process.stderr.write(`  (run \`mkdir -p .github/workflows && verify init --with-ci\` to force)\n`);
        return manifestExisted ? 1 : 0;
      case "template-missing":
        process.stderr.write(`! could not locate verify.yml template (searched: ${ciResult.path})\n`);
        return 2;
    }
  }

  if (manifestExisted && !args.flags.has("with-ci")) {
    // Manifest was already present and --with-ci wasn't passed; nothing to do.
    return 2;
  }
  return 0;
}

/**
 * Install the packaged GitHub Actions workflow template into a consumer's
 * .github/workflows/ directory. Non-destructive: skips if verify.yml already
 * exists.
 *
 * Template source resolution: look alongside the installed package (for
 * published consumers via npx) or under ~/projects/verify/templates/
 * (for dev checkout).
 */
type InstallOutcome = "written" | "already-present" | "no-workflows-dir" | "template-missing";

async function installGitHubActionsWorkflow(projectRoot: string): Promise<{
  outcome: InstallOutcome;
  path: string;
}> {
  const workflowsDir = resolve(projectRoot, ".github", "workflows");
  if (!(await fileExists(workflowsDir))) {
    return { outcome: "no-workflows-dir", path: projectRoot };
  }
  const destination = resolve(workflowsDir, "verify.yml");
  if (await fileExists(destination)) {
    return { outcome: "already-present", path: destination };
  }

  // Locate template. Try two strategies:
  //   (1) bundled with the installed package: <pkg-root>/templates/github-actions/verify.yml
  //   (2) dev checkout: ../../templates/github-actions/verify.yml relative to dist/cli.js
  const nodeFs = await import("node:fs/promises");
  const readFileAsync = nodeFs.readFile;
  const nodeUrl = await import("node:url");
  const nodePath = await import("node:path");
  const here = nodePath.dirname(nodeUrl.fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "templates", "github-actions", "verify.yml"),
    resolve(here, "..", "..", "templates", "github-actions", "verify.yml"),
  ];
  let template: string | null = null;
  for (const c of candidates) {
    try {
      template = await readFileAsync(c, "utf8");
      break;
    } catch {
      /* try next */
    }
  }
  if (template === null) {
    return { outcome: "template-missing", path: candidates.join(" or ") };
  }
  await writeFile(destination, template, "utf8");
  return { outcome: "written", path: destination };
}

async function cmdDiff(args: ParsedArgs): Promise<number> {
  const [a, b] = args.positional;
  if (a === undefined || b === undefined) {
    process.stderr.write("usage: verify diff RUN_A RUN_B  [--format markdown|json]\n");
    process.stderr.write("  each argument: ISO timestamp, run directory path, or direct report.json path\n");
    return 2;
  }
  const format = (args.flags.get("format") as string | undefined) ?? "markdown";
  if (!["markdown", "json"].includes(format)) {
    process.stderr.write(`--format must be markdown | json (got: ${format})\n`);
    return 2;
  }

  const pathA = await resolveRunArg(a);
  const pathB = await resolveRunArg(b);
  if (pathA === null) {
    process.stderr.write(`could not resolve run '${a}' to a report.json (tried timestamp + path)\n`);
    return 2;
  }
  if (pathB === null) {
    process.stderr.write(`could not resolve run '${b}' to a report.json (tried timestamp + path)\n`);
    return 2;
  }

  const { ReportSchema } = await import("./schemas.js");
  const parsedA = ReportSchema.safeParse(JSON.parse(await readFile(pathA, "utf8")));
  const parsedB = ReportSchema.safeParse(JSON.parse(await readFile(pathB, "utf8")));
  if (!parsedA.success) {
    process.stderr.write(`report A (${pathA}) failed schema validation: ${parsedA.error.message}\n`);
    return 2;
  }
  if (!parsedB.success) {
    process.stderr.write(`report B (${pathB}) failed schema validation: ${parsedB.error.message}\n`);
    return 2;
  }
  // Deep clone B's checks so computeDiff's in-place mutation does not pollute
  // the on-disk report if a caller re-reads the file.
  const reportA = parsedA.data;
  const reportB = structuredClone(parsedB.data);
  const { computeDiff } = await import("./runner/diff.js");
  const diff = computeDiff(reportB.checks, reportA);

  if (format === "json") {
    process.stdout.write(
      JSON.stringify(
        {
          a: { path: pathA, started_at: reportA.started_at, status: reportA.status },
          b: { path: pathB, started_at: reportB.started_at, status: reportB.status },
          diff,
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    process.stdout.write(renderDiffMarkdown(reportA, reportB, diff));
  }

  return diff.regressed > 0 ? 1 : 0;
}

async function resolveRunArg(raw: string): Promise<string | null> {
  // Shape 1: direct path to report.json
  if (raw.endsWith("report.json") && (await fileExists(raw))) return raw;
  // Shape 2: directory — append /report.json
  const asDirReport = resolve(raw, "report.json");
  if (await fileExists(asDirReport)) return asDirReport;
  // Shape 3: ISO timestamp (optionally with colons replaced by hyphens to
  // match the on-disk directory name). Needs project_id from ./.verify.json.
  try {
    const manifest = JSON.parse(await readFile(resolve(process.cwd(), ".verify.json"), "utf8")) as {
      project_id?: string;
    };
    if (manifest.project_id === undefined) return null;
    const candidate = resolve(process.cwd(), "runs", manifest.project_id, raw, "report.json");
    if (await fileExists(candidate)) return candidate;
    // Try with colons/dots replaced (orchestrator writes iso with - substituted)
    const normalized = raw.replace(/[:.]/g, "-");
    const candidate2 = resolve(process.cwd(), "runs", manifest.project_id, normalized, "report.json");
    if (await fileExists(candidate2)) return candidate2;
  } catch {
    return null;
  }
  return null;
}

function renderDiffMarkdown(a: Report, b: Report, diff: DiffSummary): string {
  const lines: string[] = [];
  lines.push(`# verify diff — ${a.project_id}/${a.env}`);
  lines.push("");
  lines.push(`**A:** \`${a.started_at}\`  status=**${a.status}**  fingerprint=\`${a.fingerprint}\``);
  lines.push(`**B:** \`${b.started_at}\`  status=**${b.status}**  fingerprint=\`${b.fingerprint}\``);
  lines.push("");
  const bangs: string[] = [];
  if (diff.regressed > 0) bangs.push(`🚨 **${diff.regressed} REGRESSED**`);
  if (diff.new > 0) bangs.push(`🆕 ${diff.new} new`);
  if (diff.persisting > 0) bangs.push(`⏳ ${diff.persisting} persisting`);
  if (diff.resolved > 0) bangs.push(`✅ ${diff.resolved} resolved`);
  lines.push(`**Delta:** ${bangs.length > 0 ? bangs.join(" · ") : "no change"}`);
  lines.push("");

  if (diff.regressed > 0 || diff.new > 0) {
    lines.push("## New in B");
    for (const check of b.checks) {
      for (const issue of check.issues) {
        if (issue.diff_status === "NEW" || issue.diff_status === "REGRESSED") {
          const badge = issue.diff_status === "REGRESSED" ? "🚨 REGRESSED" : "🆕 NEW";
          const vp = issue.viewport !== undefined ? `/${issue.viewport}` : "";
          lines.push(`- ${badge} \`${check.id}\` @ \`${issue.route}${vp}\`: ${issue.message}`);
        }
      }
    }
    lines.push("");
  }
  if (diff.resolved > 0) {
    lines.push("## Resolved in B (present in A, absent in B)");
    for (const issue of diff.resolved_issues) {
      const vp = issue.viewport !== undefined ? `/${issue.viewport}` : "";
      lines.push(`- ✅ \`${issue.route}${vp}\`: ${issue.message}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function cmdRecheck(args: ParsedArgs): Promise<number> {
  const findingId = args.flags.get("finding") as string | undefined;
  if (findingId === undefined) {
    process.stderr.write("usage: verify recheck --finding ID  (id from latest briefing or report)\n");
    return 2;
  }
  const explicitEnv = args.flags.get("env") as string | undefined;

  const manifestPath = resolve(process.cwd(), ".verify.json");
  if (!(await fileExists(manifestPath))) {
    process.stderr.write(`manifest not found: ${manifestPath}\n`);
    return 2;
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { project_id?: string };
  if (manifest.project_id === undefined) {
    process.stderr.write("manifest at ./.verify.json has no project_id\n");
    return 2;
  }
  const reportPath = resolve(process.cwd(), "runs", manifest.project_id, "latest", "report.json");
  if (!(await fileExists(reportPath))) {
    process.stderr.write(`no prior run to recheck against: ${reportPath} not found. Run 'verify run' first.\n`);
    return 2;
  }

  const { ReportSchema } = await import("./schemas.js");
  const parsed = ReportSchema.safeParse(JSON.parse(await readFile(reportPath, "utf8")));
  if (!parsed.success) {
    process.stderr.write(`prior report failed schema validation: ${parsed.error.message}\n`);
    return 2;
  }
  const prior = parsed.data;

  // Resolve finding id → (check_id, routes). Format: "<check_id>" or "<check_id>:<route_slug>".
  const colonIdx = findingId.indexOf(":");
  const checkId = colonIdx === -1 ? findingId : findingId.slice(0, colonIdx);
  const matched = prior.checks.find((c) => c.id === checkId);
  if (matched === undefined) {
    process.stderr.write(`finding id '${findingId}' references unknown check '${checkId}'\n`);
    return 2;
  }
  if (matched.issues.length === 0) {
    process.stderr.write(
      `finding id '${findingId}': check '${checkId}' had no failing issues in the prior report (status was ${matched.status}). Nothing to recheck.\n`,
    );
    return 0;
  }
  const routes = Array.from(new Set(matched.issues.map((i) => i.route)));

  process.stderr.write(
    `↻ recheck '${findingId}' — check=${checkId} routes=[${routes.join(", ")}] env=${explicitEnv ?? prior.env}\n`,
  );

  const outcome = await runOnce({
    manifestPath,
    env: explicitEnv ?? prior.env,
    projectRoot: process.cwd(),
    checksToRun: [checkId],
    routesToRun: routes,
    logger: createLogger(),
  });

  printRunSummary(outcome.report);
  const reCheck = outcome.report.checks.find((c) => c.id === checkId);
  if (reCheck === undefined) {
    process.stderr.write("recheck: target check did not run (likely viewport-agnostic skip)\n");
    return 2;
  }
  if (reCheck.status === "PASS") {
    process.stdout.write(`\n✅ '${findingId}' resolved — ${checkId} now PASSes on ${routes.join(", ")}.\n`);
    return 0;
  }
  process.stdout.write(
    `\n${reCheck.status === "FAIL" ? "✗" : "!"} '${findingId}' still ${reCheck.status} (${reCheck.issues.length} issue${reCheck.issues.length === 1 ? "" : "s"}). See ${outcome.reportPath}.\n`,
  );
  return reCheck.status === "FAIL" ? 1 : 2;
}

async function cmdBriefing(args: ParsedArgs): Promise<number> {
  const format = (args.flags.get("format") as string | undefined) ?? "markdown";
  if (!["markdown", "html", "agent-prompt"].includes(format)) {
    process.stderr.write(`--format must be markdown | html | agent-prompt (got: ${format})\n`);
    return 2;
  }
  const outputPath = args.flags.get("output") as string | undefined;
  const explicitProject = args.flags.get("project") as string | undefined;
  let fromRun = args.flags.get("from-run") as string | undefined;

  let projectId = explicitProject;
  if (fromRun === undefined) {
    if (projectId === undefined) {
      try {
        const manifest = JSON.parse(await readFile(resolve(process.cwd(), ".verify.json"), "utf8")) as {
          project_id?: string;
        };
        projectId = manifest.project_id;
      } catch {
        process.stderr.write("could not infer project_id from ./.verify.json — pass --project ID or --from-run PATH\n");
        return 2;
      }
    }
    if (projectId === undefined) {
      process.stderr.write("manifest at ./.verify.json has no project_id field\n");
      return 2;
    }
    fromRun = resolve(process.cwd(), "runs", projectId, "latest", "report.json");
  }

  if (!(await fileExists(fromRun))) {
    process.stderr.write(`report not found: ${fromRun}\n`);
    return 2;
  }

  const reportRaw = JSON.parse(await readFile(fromRun, "utf8")) as unknown;
  const { ReportSchema } = await import("./schemas.js");
  const parsed = ReportSchema.safeParse(reportRaw);
  if (!parsed.success) {
    process.stderr.write(`report at ${fromRun} failed schema validation: ${parsed.error.message}\n`);
    return 2;
  }
  const { renderBriefing } = await import("./briefing/generate.js");
  const { resolveFixTemplate } = await import("./briefing/fixes.js");
  const { detectStack, workspaceStackFor } = await import("./runner/detect-stack.js");
  const topStack = await detectStack(process.cwd()).catch(() => "generic" as const);
  const stack =
    topStack === "monorepo-mixed"
      ? await pickMonorepoStack(process.cwd(), parsed.data.env, workspaceStackFor)
      : topStack;

  // Optional reverification: re-probe each FAILed check before rendering, so
  // the briefing reflects RIGHT NOW (not report.ended_at). Opt-in via
  // --reverify (unconditional) or --reverify-if-older-than DURATION.
  const reverifyFlag = args.flags.get("reverify") === true;
  const reverifyIfOlderThan = args.flags.get("reverify-if-older-than") as string | undefined;
  let reverified: Record<string, { verifiedAt: string; resolved: boolean }> | undefined;
  if (reverifyFlag || reverifyIfOlderThan !== undefined) {
    const staleCheck = reverifyIfOlderThan !== undefined ? isStale(parsed.data.ended_at, reverifyIfOlderThan) : true;
    if (reverifyIfOlderThan !== undefined && !staleCheck) {
      process.stderr.write(`↻ report is fresh (< ${reverifyIfOlderThan}) — skipping reverify\n`);
    } else {
      reverified = await reverifyFindings(parsed.data, process.cwd());
    }
  }

  const briefing = renderBriefing(parsed.data, {
    format: format as "markdown" | "html" | "agent-prompt",
    stack,
    fixTemplateResolver: resolveFixTemplate,
    ...(reverified !== undefined ? { reverified } : {}),
  });

  if (outputPath !== undefined) {
    await writeFile(outputPath, briefing, "utf8");
    process.stderr.write(`✓ briefing written to ${outputPath}\n`);
  } else {
    process.stdout.write(briefing);
  }
  return 0;
}

type SchemaName = "manifest" | "report" | "suppressions";
const VALID_SCHEMA_NAMES: readonly SchemaName[] = ["manifest", "report", "suppressions"];

function schemaFilename(name: SchemaName): string {
  return `${name}.schema.json`;
}

async function cmdSchema(args: ParsedArgs): Promise<number> {
  // Two shapes: `verify schema NAME` and `verify schema check FILE`.
  // We dispatch by inspecting the first positional.
  const sub = args.positional[0];
  if (sub === undefined) {
    process.stderr.write("usage: verify schema NAME  (manifest|report|suppressions)\n");
    process.stderr.write("       verify schema check FILE [--against NAME]\n");
    return 2;
  }

  const schemaDir = resolve(__here, "..", "schemas");

  if (sub === "check") {
    const filePath = args.positional[1];
    if (filePath === undefined) {
      process.stderr.write("usage: verify schema check FILE [--against NAME]\n");
      return 2;
    }
    if (!(await fileExists(filePath))) {
      process.stderr.write(`file not found: ${filePath}\n`);
      return 2;
    }
    const explicitAgainst = args.flags.get("against") as string | undefined;
    const targetName = explicitAgainst !== undefined ? explicitAgainst : guessSchemaName(filePath);
    if (targetName === null || !(VALID_SCHEMA_NAMES as readonly string[]).includes(targetName)) {
      process.stderr.write(`could not infer schema for '${filePath}'. pass --against manifest|report|suppressions\n`);
      return 2;
    }
    const raw = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    const result = await validateAgainst(raw, targetName as SchemaName);
    if (result.ok) {
      process.stdout.write(`✓ ${filePath} validates against ${targetName} schema (v${result.version}).\n`);
      return 0;
    }
    process.stderr.write(`✗ ${filePath} fails ${targetName} schema:\n`);
    for (const issue of result.errors) process.stderr.write(`  - ${issue}\n`);
    return 1;
  }

  // Print mode: `verify schema NAME`
  if (!(VALID_SCHEMA_NAMES as readonly string[]).includes(sub)) {
    process.stderr.write(`unknown schema: ${sub}. valid: ${VALID_SCHEMA_NAMES.join(", ")}\n`);
    return 2;
  }
  const path = resolve(schemaDir, schemaFilename(sub as SchemaName));
  if (!(await fileExists(path))) {
    process.stderr.write(`schema file missing on disk: ${path}\n`);
    return 2;
  }
  process.stdout.write(await readFile(path, "utf8"));
  return 0;
}

function guessSchemaName(filePath: string): SchemaName | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith("/.verify.json") || lower.endsWith(".verify.json")) return "manifest";
  if (lower.endsWith("/report.json") || lower.includes("/runs/")) return "report";
  if (lower.endsWith(".verify-suppress.json")) return "suppressions";
  return null;
}

async function validateAgainst(
  raw: unknown,
  name: SchemaName,
): Promise<{ ok: true; version: string } | { ok: false; errors: string[] }> {
  const { ManifestSchema, ReportSchema } = await import("./schemas.js");
  if (name === "manifest") {
    const r = ManifestSchema.safeParse(raw);
    if (r.success) return { ok: true, version: "1" };
    return { ok: false, errors: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  if (name === "report") {
    const r = ReportSchema.safeParse(raw);
    if (r.success) return { ok: true, version: "1" };
    return { ok: false, errors: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  // suppressions: validate via the standalone JSON Schema using a tiny ad-hoc
  // checker (avoid pulling in ajv as a runtime dep). The shape is small.
  const errors = validateSuppressionsShape(raw);
  if (errors.length === 0) return { ok: true, version: "1" };
  return { ok: false, errors };
}

function validateSuppressionsShape(raw: unknown): string[] {
  const errs: string[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return ["(root): must be an object"];
  }
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== "1") errs.push('version: must be "1"');
  if (!Array.isArray(obj["suppressions"])) {
    errs.push("suppressions: must be an array");
    return errs;
  }
  const list = obj["suppressions"] as unknown[];
  for (let i = 0; i < list.length; i += 1) {
    const s: unknown = list[i];
    const prefix = `suppressions[${i}]`;
    if (s === null || typeof s !== "object" || Array.isArray(s)) {
      errs.push(`${prefix}: must be an object`);
      continue;
    }
    const e = s as Record<string, unknown>;
    if (typeof e["check_id"] !== "string" || !/^[a-z][a-z0-9-]*$/.test(e["check_id"])) {
      errs.push(`${prefix}.check_id: must match ^[a-z][a-z0-9-]*$`);
    }
    if (typeof e["pattern"] !== "string" || (e["pattern"] as string).length < 1) {
      errs.push(`${prefix}.pattern: must be non-empty string`);
    }
    if (typeof e["reason"] !== "string" || (e["reason"] as string).length < 10) {
      errs.push(`${prefix}.reason: must be string of >= 10 chars`);
    }
    if (e["route"] !== undefined && (typeof e["route"] !== "string" || !(e["route"] as string).startsWith("/"))) {
      errs.push(`${prefix}.route: must start with /`);
    }
    if (e["viewport"] !== undefined && e["viewport"] !== "desktop" && e["viewport"] !== "mobile") {
      errs.push(`${prefix}.viewport: must be desktop or mobile`);
    }
    if (
      e["expires"] !== undefined &&
      (typeof e["expires"] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(e["expires"] as string))
    ) {
      errs.push(`${prefix}.expires: must be YYYY-MM-DD`);
    }
  }
  return errs;
}

/**
 * Reverify each FAILed check from a report by running it scoped to its
 * existing routes, returning a per-check map of fresh timestamps and current
 * pass/fail status. Feeds --reverify into the briefing layer.
 */
async function reverifyFindings(
  report: Report,
  projectRoot: string,
): Promise<Record<string, { verifiedAt: string; resolved: boolean }>> {
  const out: Record<string, { verifiedAt: string; resolved: boolean }> = {};
  const failing = report.checks.filter((c) => c.status === "FAIL" && c.issues.length > 0);
  if (failing.length === 0) return out;

  process.stderr.write(`↻ reverifying ${failing.length} failing check${failing.length === 1 ? "" : "s"}...\n`);
  const manifestPath = resolve(projectRoot, ".verify.json");

  for (const check of failing) {
    const routes = Array.from(new Set(check.issues.map((i) => i.route)));
    try {
      const outcome = await runOnce({
        manifestPath,
        env: report.env,
        projectRoot,
        checksToRun: [check.id],
        routesToRun: routes,
        logger: createLogger({ stream: "none" }),
      });
      const reChecked = outcome.report.checks.find((c) => c.id === check.id);
      const resolved = reChecked?.status === "PASS";
      out[check.id] = { verifiedAt: outcome.report.ended_at, resolved };
      process.stderr.write(`  ${resolved ? "✓ resolved" : "✗ still failing"} — ${check.id}\n`);
    } catch (e: unknown) {
      process.stderr.write(`  ! recheck error for ${check.id}: ${e instanceof Error ? e.message : String(e)}\n`);
      // leave unmapped — briefing will use report.ended_at as fallback
    }
  }
  return out;
}

/**
 * Returns true when `endedAt` is older than the parsed duration (e.g., "1h").
 * Returns false on parse error (treat as fresh — safer default).
 */
function isStale(endedAt: string, durationSpec: string): boolean {
  const m = /^(\d+)([dhm])$/.exec(durationSpec);
  if (m === null || m[1] === undefined || m[2] === undefined) return false;
  const n = Number.parseInt(m[1], 10);
  const ms = m[2] === "d" ? n * 86400_000 : m[2] === "h" ? n * 3600_000 : n * 60_000;
  return Date.now() - Date.parse(endedAt) > ms;
}

/**
 * For monorepo consumers, pick the per-workspace stack that best matches the
 * report's env name. Heuristic: take env tokens (split by `_`, `-`, `.`) and
 * find workspace paths whose basename contains any token. First match wins;
 * fall back to "generic" when nothing matches.
 *
 * Example matches for a typical monorepo layout:
 *   env=prod_portal     -> apps/portal     -> next-app-router-15
 *   env=prod_marketing  -> apps/marketing  -> astro-4
 *   env=prod_admin      -> apps/admin      -> next-app-router-15
 */
async function pickMonorepoStack(
  projectRoot: string,
  env: string,
  wsfor: (projectRoot: string, targetPath: string) => Promise<string>,
): Promise<string> {
  const tokens = env
    .split(/[_.-]+/)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length > 0 && t !== "prod" && t !== "staging" && t !== "dev" && t !== "local");
  const { readFile: rf } = await import("node:fs/promises");
  try {
    const cache = JSON.parse(await rf(resolve(projectRoot, ".verify", "project-state.json"), "utf8")) as {
      workspaces?: Array<{ path: string; stack: string }>;
    };
    const ws = cache.workspaces ?? [];
    for (const w of ws) {
      const basename = w.path.split(/[/\\]/).pop()?.toLowerCase() ?? "";
      if (tokens.some((t) => basename.includes(t))) return w.stack;
    }
  } catch {
    // cache missing / malformed — fall through
  }
  return wsfor(projectRoot, ".").catch(() => "generic");
}

async function cmdFleet(args: ParsedArgs): Promise<number> {
  const project = args.flags.get("project") as string | undefined;
  const since = args.flags.get("since") as string | undefined;
  const format = (args.flags.get("format") as string | undefined) ?? "table";
  const trendMode = args.flags.has("trend");
  const coverageMode = args.flags.has("coverage");
  if (!["table", "json"].includes(format)) {
    process.stderr.write(`--format must be table | json (got: ${format})\n`);
    return 2;
  }

  const { expanduser } = await import("./util/expanduser.js");
  const nowDate = new Date();

  // Coverage mode reports adoption across the portfolio — which projects have
  // .verify.json + workflow + recent passing runs. Independent of JSONL feed
  // so it works even in a cold state.
  if (coverageMode) {
    const { runCoverage, renderCoverageTable } = await import("./cli-commands/coverage.js");
    const report = await runCoverage({
      ...(project !== undefined ? { onlyProject: project } : {}),
      historyDbPath: expanduser("~/.verify/history.db"),
    });
    if (format === "json") {
      process.stdout.write(JSON.stringify({ generated_at: nowDate.toISOString(), ...report }, null, 2) + "\n");
    } else {
      process.stdout.write(renderCoverageTable(report));
    }
    // Exit 1 if coverage under 90%; 0 otherwise. Lets CI gate on coverage.
    return report.coverage_pct < 90 ? 1 : 0;
  }

  // Trend mode reads from the v0.9.0 SQLite history store (dual-written
  // alongside the JSONL feed). Emits time-series suitable for sparklines
  // in the v1.0.0 dashboard. JSONL path remains the default for back-compat.
  if (trendMode) {
    let sinceIsoTrend: string;
    if (since !== undefined) {
      const ms = parseDuration(since);
      if (ms === null) {
        process.stderr.write(`--since must be Nd, Nh, or Nm (got: ${since})\n`);
        return 2;
      }
      sinceIsoTrend = new Date(nowDate.getTime() - ms).toISOString();
    } else {
      // Default: last 30d when --trend is requested without --since.
      sinceIsoTrend = new Date(nowDate.getTime() - 30 * 24 * 3_600 * 1000).toISOString();
    }
    const { readTrend } = await import("./fleet/storage.js");
    let trend = readTrend(sinceIsoTrend);
    if (project !== undefined) trend = trend.filter((t) => t.project_id === project);
    process.stdout.write(
      JSON.stringify({ generated_at: nowDate.toISOString(), since: sinceIsoTrend, trend }, null, 2) + "\n",
    );
    return 0;
  }

  const eventsPath = expanduser("~/.verify/events.jsonl");
  let raw: string;
  try {
    raw = await readFile(eventsPath, "utf8");
  } catch {
    process.stderr.write(`no events recorded yet at ${eventsPath}\n`);
    return 0;
  }
  const lines = raw.split("\n");

  let sinceIso: string | undefined;
  if (since !== undefined) {
    const ms = parseDuration(since);
    if (ms === null) {
      process.stderr.write(`--since must be Nd, Nh, or Nm (got: ${since})\n`);
      return 2;
    }
    sinceIso = new Date(nowDate.getTime() - ms).toISOString();
  }

  const { aggregateEvents, renderFleetTable } = await import("./fleet/aggregate.js");
  const summaries = aggregateEvents(lines, {
    ...(project !== undefined ? { project } : {}),
    ...(sinceIso !== undefined ? { sinceIso } : {}),
  });

  if (format === "json") {
    process.stdout.write(JSON.stringify({ generated_at: nowDate.toISOString(), summaries }, null, 2) + "\n");
  } else {
    process.stdout.write(renderFleetTable(summaries, nowDate.toISOString()));
  }

  // Exit 1 if anything is currently failing; 0 otherwise. Lets CI fold the
  // portfolio check into a single boolean gate.
  return summaries.some((s) => s.last_status !== "PASS") ? 1 : 0;
}

/**
 * Parse "7d", "24h", "30m" into milliseconds. Returns null on invalid input.
 */
function parseDuration(s: string): number | null {
  const m = /^(\d+)([dhm])$/.exec(s);
  if (m === null || m[1] === undefined || m[2] === undefined) return null;
  const n = Number.parseInt(m[1], 10);
  switch (m[2]) {
    case "d":
      return n * 24 * 60 * 60 * 1000;
    case "h":
      return n * 60 * 60 * 1000;
    case "m":
      return n * 60 * 1000;
    default:
      return null;
  }
}

async function cmdMcp(): Promise<number> {
  const { startMcpServer } = await import("./mcp/server.js");
  await startMcpServer();
  return 0;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function printRunSummary(r: Report): void {
  // Glyph per coherence contract (v0.11.1+):
  //   ✓ PASS — clean green
  //   ⚠ PASS_WITH_WARNINGS — exit 0, gate passed, tolerated FAILs exist
  //   ✗ FAIL — exit 1, blocking failure
  //   ! ERROR — exit 2, verify itself broke
  const glyph = r.status === "PASS" ? "✓" : r.status === "PASS_WITH_WARNINGS" ? "⚠" : r.status === "FAIL" ? "✗" : "!";
  const byTier = r.summary.failed_by_tier;
  const tierBreakdown =
    byTier !== undefined && r.summary.checks_failed > 0
      ? `  [${(["P0", "P1", "P2", "P3", "P4"] as const)
          .filter((t) => byTier[t] > 0)
          .map((t) => `${t}:${byTier[t]}`)
          .join(" ")}]`
      : "";
  const d = r.diff;
  const diffBreakdown =
    d !== undefined && d.against_run !== null && (d.new > 0 || d.resolved > 0 || d.regressed > 0)
      ? `  diff[${d.regressed > 0 ? `REGRESSED:${d.regressed} ` : ""}new:${d.new} resolved:${d.resolved}]`
      : "";
  const toleratedSuffix =
    r.summary.tolerated_warnings !== undefined && r.summary.tolerated_warnings > 0
      ? `  (${r.summary.tolerated_warnings} tolerated)`
      : "";
  const line = `${glyph} verify  ${r.summary.checks_run} checks  ${r.summary.checks_passed} pass / ${r.summary.checks_failed} fail${toleratedSuffix}${tierBreakdown}${diffBreakdown}  ${r.duration_ms}ms  ${r.artifacts_dir}\n`;
  process.stdout.write(line);
}

function renderJunit(r: {
  status: string;
  project_id: string;
  env: string;
  checks: Array<{ id: string; status: string; issues: Array<{ route: string; message: string }>; duration_ms: number }>;
}): string {
  const failures = r.checks.filter((c) => c.status === "FAIL" || c.status === "ERROR").length;
  const cases = r.checks
    .map((c) => {
      const timeSec = (c.duration_ms / 1000).toFixed(3);
      if (c.status === "PASS") {
        return `    <testcase name="${escapeXml(c.id)}" classname="verify.${escapeXml(r.project_id)}.${escapeXml(r.env)}" time="${timeSec}"/>`;
      }
      const fail = c.issues
        .map(
          (i) => `      <failure message="${escapeXml(i.message)}">${escapeXml(`${i.route}: ${i.message}`)}</failure>`,
        )
        .join("\n");
      return `    <testcase name="${escapeXml(c.id)}" classname="verify.${escapeXml(r.project_id)}.${escapeXml(r.env)}" time="${timeSec}">\n${fail}\n    </testcase>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="verify" tests="${r.checks.length}" failures="${failures}">
  <testsuite name="verify.${escapeXml(r.project_id)}.${escapeXml(r.env)}" tests="${r.checks.length}" failures="${failures}">
${cases}
  </testsuite>
</testsuites>
`;
}

function escapeXml(s: string): string {
  return s.replace(
    /[<>&'"]/g,
    (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c] ?? c,
  );
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  });
