import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { detectStack, type Stack } from "../runner/detect-stack.js";

/**
 * `verify adopt` scans a REGISTRY.json (a portfolio manifest), finds every
 * project with a web surface (live_url, s3_bucket, or deploy workflow), and
 * scaffolds `.verify.json` + `.github/workflows/verify.yml` per project.
 * Non-destructive.
 *
 * Design principles:
 *   - Default is interactive (one Y/n per candidate). --auto skips prompts.
 *   - --dry-run previews without writing.
 *   - Base_url inferred from REGISTRY `infrastructure.live_url`; if absent
 *     and a deploy workflow exists, prompt the operator (or skip under --auto).
 *   - Framework defaults come from detectStack(). react-vite-6, astro-4,
 *     next-app-router-15, and next-pages-router-14 each get a
 *     framework-tailored forbidden_text list.
 *   - Workflow template is the packaged `templates/github-actions/verify.yml`.
 */

export interface AdoptOptions {
  registryPath?: string;
  /** Root that contains project directories (defaults to ~/projects). */
  projectsRoot?: string;
  /** Commit changes without prompting. */
  auto?: boolean;
  /** Preview only; write nothing. */
  dryRun?: boolean;
  /** Restrict to a single project_id. */
  onlyProject?: string;
  /** Optional readline-style prompt for interactive mode; inject in tests. */
  prompt?: (question: string) => Promise<string>;
  /** Injectable stdout writer for tests. */
  stdout?: (s: string) => void;
  /** Injectable stderr writer for tests. */
  stderr?: (s: string) => void;
}

export interface AdoptOutcome {
  project_id: string;
  project_path: string;
  manifest_action: "created" | "existing" | "skipped";
  workflow_action: "created" | "existing" | "no-workflows-dir" | "skipped";
  reason_if_skipped?: string;
}

export interface AdoptReport {
  candidates_considered: number;
  outcomes: AdoptOutcome[];
}

export async function runAdopt(opts: AdoptOptions = {}): Promise<AdoptReport> {
  const projectsRoot = opts.projectsRoot ?? join(homedir(), "projects");
  const registryPath = opts.registryPath ?? join(projectsRoot, "registry", "REGISTRY.json");
  const stdout = opts.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = opts.stderr ?? ((s: string) => process.stderr.write(s));
  const prompt = opts.prompt ?? defaultPrompt;

  const registry = JSON.parse(await readFile(registryPath, "utf8")) as Registry;
  const candidates: Candidate[] = [];

  for (const app of registry.apps) {
    if (opts.onlyProject !== undefined && app.app_id !== opts.onlyProject) continue;
    const candidate = await classifyCandidate(app, projectsRoot);
    if (candidate !== null) candidates.push(candidate);
  }

  stdout(`verify adopt — scanning ${registry.apps.length} registry entries\n`);
  stdout(`${candidates.length} web-surface candidates identified\n\n`);

  const outcomes: AdoptOutcome[] = [];

  for (const c of candidates) {
    stdout(`── ${c.app_id} (${c.project_path})\n`);
    stdout(`   live_url: ${c.live_url ?? "(none — will skip manifest unless --auto with base_url override)"}\n`);

    const manifestPath = join(c.project_path, ".verify.json");
    const workflowPath = join(c.project_path, ".github", "workflows", "verify.yml");
    const manifestExists = await fileExists(manifestPath);
    const workflowExists = await fileExists(workflowPath);
    const workflowsDirExists = await fileExists(join(c.project_path, ".github", "workflows"));

    if (manifestExists && workflowExists) {
      stdout(`   ✓ already adopted (both files present)\n\n`);
      outcomes.push({
        project_id: c.app_id,
        project_path: c.project_path,
        manifest_action: "existing",
        workflow_action: "existing",
      });
      continue;
    }

    // Show what we propose to write + confirm (unless --auto).
    const actions: string[] = [];
    if (!manifestExists) actions.push(`+ ${manifestPath}`);
    else actions.push(`· ${manifestPath} (exists — leave untouched)`);
    if (!workflowExists && workflowsDirExists) actions.push(`+ ${workflowPath}`);
    else if (workflowExists) actions.push(`· ${workflowPath} (exists — leave untouched)`);
    else actions.push(`! ${workflowPath} (skipping — .github/workflows/ absent)`);

    stdout(`   proposal:\n`);
    for (const a of actions) stdout(`     ${a}\n`);

    if (opts.dryRun === true) {
      stdout(`   [dry-run — no writes]\n\n`);
      outcomes.push({
        project_id: c.app_id,
        project_path: c.project_path,
        manifest_action: manifestExists ? "existing" : "skipped",
        workflow_action: workflowExists ? "existing" : workflowsDirExists ? "skipped" : "no-workflows-dir",
        reason_if_skipped: "dry-run",
      });
      continue;
    }

    if (opts.auto !== true) {
      const answer = (await prompt(`   proceed with ${c.app_id}? [Y/n] `)).trim().toLowerCase();
      if (answer === "n" || answer === "no") {
        stdout(`   [skipped by operator]\n\n`);
        outcomes.push({
          project_id: c.app_id,
          project_path: c.project_path,
          manifest_action: manifestExists ? "existing" : "skipped",
          workflow_action: workflowExists ? "existing" : "skipped",
          reason_if_skipped: "operator-declined",
        });
        continue;
      }
    }

    // Write manifest if missing and we have enough info.
    let manifestAction: AdoptOutcome["manifest_action"] = "existing";
    if (!manifestExists) {
      if (c.live_url === null) {
        stderr(
          `   ! cannot scaffold manifest: no live_url in REGISTRY. Add infrastructure.live_url or run init manually.\n`,
        );
        manifestAction = "skipped";
      } else {
        const manifestBody = await scaffoldManifest({
          projectId: c.app_id,
          projectPath: c.project_path,
          liveUrl: c.live_url,
          stack: c.stack,
        });
        await writeFile(manifestPath, manifestBody, "utf8");
        stdout(`   ✓ wrote ${manifestPath}\n`);
        manifestAction = "created";
      }
    }

    // Install workflow if absent AND .github/workflows/ exists.
    let workflowAction: AdoptOutcome["workflow_action"];
    if (workflowExists) {
      workflowAction = "existing";
    } else if (!workflowsDirExists) {
      workflowAction = "no-workflows-dir";
      stdout(`   · .github/workflows/ absent — skipping workflow install\n`);
    } else {
      const template = await loadWorkflowTemplate();
      await writeFile(workflowPath, template, "utf8");
      stdout(`   ✓ wrote ${workflowPath}\n`);
      workflowAction = "created";
    }

    outcomes.push({
      project_id: c.app_id,
      project_path: c.project_path,
      manifest_action: manifestAction,
      workflow_action: workflowAction,
    });
    stdout("\n");
  }

  // Final summary.
  const created = outcomes.filter((o) => o.manifest_action === "created" || o.workflow_action === "created").length;
  const already = outcomes.filter((o) => o.manifest_action === "existing" && o.workflow_action === "existing").length;
  const skipped = outcomes.length - created - already;
  stdout(`summary: ${created} adopted · ${already} already green · ${skipped} skipped\n`);

  return { candidates_considered: candidates.length, outcomes };
}

interface Registry {
  apps: RegistryApp[];
}

interface RegistryApp {
  app_id: string;
  name?: string;
  type?: string;
  local_path?: string;
  infrastructure?: {
    live_url?: string;
    s3_bucket?: string;
    cloudfront_distribution?: string;
    [k: string]: unknown;
  } | null;
  [k: string]: unknown;
}

interface Candidate {
  app_id: string;
  project_path: string;
  live_url: string | null;
  stack: Stack;
}

async function classifyCandidate(app: RegistryApp, projectsRoot: string): Promise<Candidate | null> {
  if (app.local_path === undefined) return null;
  // Projects with a live_url OR s3_bucket are definite web-deployers.
  // Projects of type venture/marketing without URL are candidates IFF they
  // have a deploy workflow — we check filesystem to confirm.
  const infra = (app.infrastructure ?? {}) as { live_url?: string; s3_bucket?: string };
  const liveUrl = typeof infra.live_url === "string" ? infra.live_url : null;
  const hasS3 = typeof infra.s3_bucket === "string" && !infra.s3_bucket.startsWith("TBD");

  let isWebDeployer = liveUrl !== null || hasS3;
  const projectPath = resolve(projectsRoot, app.local_path.replace(/\/$/, ""));

  if (!isWebDeployer && (app.type === "venture" || app.type === "marketing")) {
    // Probe for a deploy workflow.
    isWebDeployer = await hasDeployWorkflow(projectPath);
  }

  if (!isWebDeployer) return null;
  if (!(await fileExists(projectPath))) return null;

  let stack: Stack = "generic";
  try {
    stack = await detectStack(projectPath);
  } catch {
    // ignore — detectStack writes a cache; if that fails we just use generic
  }
  return { app_id: app.app_id, project_path: projectPath, live_url: liveUrl, stack };
}

async function hasDeployWorkflow(projectPath: string): Promise<boolean> {
  const workflowsDir = join(projectPath, ".github", "workflows");
  try {
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(workflowsDir);
    // Web-surface deploys specifically — exclude lambda/terraform/mobile
    // workflows which match "deploy-*" but aren't web deploys.
    return entries.some((f) => {
      if (!f.endsWith(".yml") && !f.endsWith(".yaml")) return false;
      if (!/^deploy[-.]/i.test(f)) return false;
      return !/lambda|terraform|mobile|ios|android|ecs|function/i.test(f);
    });
  } catch {
    return false;
  }
}

interface ScaffoldInput {
  projectId: string;
  projectPath: string;
  liveUrl: string;
  stack: Stack;
}

async function scaffoldManifest(input: ScaffoldInput): Promise<string> {
  const host = new URL(input.liveUrl).host;
  const forbiddenByStack: Record<Stack, string[]> = {
    "next-app-router-15": ["{{", "undefined", "Lorem ipsum", "TODO", "[object Object]"],
    "next-pages-router-14": ["{{", "undefined", "Lorem ipsum", "TODO", "[object Object]"],
    "astro-4": ["{{", "undefined", "Lorem ipsum", "TODO"],
    "react-vite-6": ["{{", "${", "undefined", "Lorem ipsum", "TODO"],
    generic: ["{{", "undefined", "Lorem ipsum", "TODO"],
    "monorepo-mixed": ["{{", "undefined", "Lorem ipsum", "TODO"],
  };
  const manifest = {
    version: "1",
    project_id: input.projectId,
    site: {
      name: input.projectId,
      description: `verify-adopted via REGISTRY on ${new Date().toISOString().slice(0, 10)}`,
    },
    envs: { prod: { base_url: input.liveUrl.replace(/\/$/, "") } },
    routes: ["/"],
    viewports: ["desktop", "mobile"],
    expectations: {
      forbidden_text: forbiddenByStack[input.stack],
      canonical_hosts: [host],
      // v0.12.0 enterprise-baseline checks: sane defaults; consumers can tune.
      // cors-config is NOT scaffolded — only meaningful when api.contracts is
      // declared with a different origin (let consumer add after first run).
      // third-party-resilience is NOT scaffolded — opt-in to avoid doubling
      // page-load count globally without consent.
      cache_headers: {
        hashed_min_max_age_seconds: 31536000,
        unhashed_min_max_age_seconds: 3600,
      },
      dependency_cve: {
        max_severity: "high",
        ignore_dev: true,
      },
    },
  };
  return JSON.stringify(manifest, null, 2) + "\n";
}

async function loadWorkflowTemplate(): Promise<string> {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "templates", "github-actions", "verify.yml"),
    resolve(here, "..", "..", "templates", "github-actions", "verify.yml"),
  ];
  for (const c of candidates) {
    try {
      return await readFile(c, "utf8");
    } catch {
      /* try next */
    }
  }
  throw new Error(`verify.yml template not found (searched: ${candidates.join(", ")})`);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function defaultPrompt(question: string): Promise<string> {
  return new Promise((res) => {
    const chunks: Buffer[] = [];
    process.stdout.write(question);
    process.stdin.setEncoding("utf8");
    const onData = (chunk: Buffer): void => {
      const s = chunk.toString("utf8");
      const newlineIdx = s.indexOf("\n");
      if (newlineIdx === -1) {
        chunks.push(chunk);
      } else {
        chunks.push(Buffer.from(s.slice(0, newlineIdx), "utf8"));
        process.stdin.removeListener("data", onData);
        process.stdin.pause();
        res(Buffer.concat(chunks).toString("utf8"));
      }
    };
    process.stdin.on("data", onData);
    process.stdin.resume();
  });
}

void mkdir; // may use later for .github/workflows/ auto-create under --force
