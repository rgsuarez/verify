import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { runAdopt } from "../../src/cli-commands/adopt.js";

/**
 * Adopt command tests. Scaffold a fake REGISTRY.json + simulated projects_root
 * with a mix of web-surface and non-web-surface apps; assert the adopt
 * command writes the right files (or skips correctly).
 */

function mkRegistry(apps: Array<Record<string, unknown>>): string {
  return (
    JSON.stringify(
      {
        registry_version: "2.2.2",
        apps,
      },
      null,
      2,
    ) + "\n"
  );
}

describe("verify adopt", () => {
  let tempRoot: string;
  let projectsRoot: string;
  let registryPath: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "verify-adopt-"));
    projectsRoot = join(tempRoot, "projects");
    registryPath = join(projectsRoot, "registry", "REGISTRY.json");
    await mkdir(join(projectsRoot, "registry"), { recursive: true });
  });

  it("scaffolds .verify.json + workflow for a web-surface project with live_url", async () => {
    // Set up: REGISTRY has one venture with live_url; project dir exists with
    // .github/workflows/ folder already present.
    await mkdir(join(projectsRoot, "acme"), { recursive: true });
    await mkdir(join(projectsRoot, "acme", ".github", "workflows"), { recursive: true });
    await writeFile(join(projectsRoot, "acme", "package.json"), JSON.stringify({ dependencies: { react: "18", vite: "5" } }));

    await writeFile(
      registryPath,
      mkRegistry([
        {
          app_id: "acme",
          type: "venture",
          local_path: "acme/",
          infrastructure: { live_url: "https://acme.test" },
        },
      ]),
    );

    const out: string[] = [];
    const report = await runAdopt({
      registryPath,
      projectsRoot,
      auto: true,
      stdout: (s) => out.push(s),
    });

    expect(report.candidates_considered).toBe(1);
    expect(report.outcomes[0]?.manifest_action).toBe("created");
    expect(report.outcomes[0]?.workflow_action).toBe("created");

    const manifest = JSON.parse(await readFile(join(projectsRoot, "acme", ".verify.json"), "utf8")) as {
      project_id: string;
      envs: Record<string, { base_url: string }>;
      expectations: { forbidden_text: string[]; canonical_hosts: string[] };
    };
    expect(manifest.project_id).toBe("acme");
    expect(manifest.envs["prod"]?.base_url).toBe("https://acme.test");
    expect(manifest.expectations.canonical_hosts).toContain("acme.test");
    expect(manifest.expectations.forbidden_text).toContain("${"); // react-vite-6 stack

    const workflow = await readFile(join(projectsRoot, "acme", ".github", "workflows", "verify.yml"), "utf8");
    expect(workflow).toMatch(/^name: verify$/m);
  });

  it("does not overwrite existing .verify.json or workflow", async () => {
    await mkdir(join(projectsRoot, "acme", ".github", "workflows"), { recursive: true });
    const existingManifest = JSON.stringify({ version: "1", project_id: "acme-custom", envs: {}, routes: ["/"] });
    const existingWorkflow = "name: custom\n";
    await writeFile(join(projectsRoot, "acme", ".verify.json"), existingManifest);
    await writeFile(join(projectsRoot, "acme", ".github", "workflows", "verify.yml"), existingWorkflow);

    await writeFile(
      registryPath,
      mkRegistry([
        { app_id: "acme", type: "venture", local_path: "acme/", infrastructure: { live_url: "https://acme.test" } },
      ]),
    );

    await runAdopt({ registryPath, projectsRoot, auto: true, stdout: () => {} });

    expect(await readFile(join(projectsRoot, "acme", ".verify.json"), "utf8")).toBe(existingManifest);
    expect(await readFile(join(projectsRoot, "acme", ".github", "workflows", "verify.yml"), "utf8")).toBe(
      existingWorkflow,
    );
  });

  it("skips non-web-surface apps (infrastructure type, no live_url)", async () => {
    await mkdir(join(projectsRoot, "svc"), { recursive: true });
    await writeFile(
      registryPath,
      mkRegistry([
        {
          app_id: "svc",
          type: "infrastructure",
          local_path: "svc/",
          infrastructure: { port: 7777 },
        },
      ]),
    );

    const report = await runAdopt({ registryPath, projectsRoot, auto: true, stdout: () => {} });
    expect(report.candidates_considered).toBe(0);
    expect(report.outcomes).toHaveLength(0);
  });

  it("detects venture project with deploy workflow even when REGISTRY lacks live_url", async () => {
    await mkdir(join(projectsRoot, "launchpad", ".github", "workflows"), { recursive: true });
    await writeFile(
      join(projectsRoot, "launchpad", ".github", "workflows", "deploy-frontend.yml"),
      "name: Deploy\n",
    );
    await writeFile(
      registryPath,
      mkRegistry([
        {
          app_id: "launchpad",
          type: "venture",
          local_path: "launchpad/",
        },
      ]),
    );

    const report = await runAdopt({
      registryPath,
      projectsRoot,
      auto: true,
      stdout: () => {},
      stderr: () => {},
    });
    expect(report.candidates_considered).toBe(1);
    // No live_url → manifest scaffolding is skipped, but workflow still drops
    // since .github/workflows/ exists (deploy-frontend.yml is separate from verify.yml).
    expect(report.outcomes[0]?.manifest_action).toBe("skipped");
    expect(report.outcomes[0]?.workflow_action).toBe("created");
  });

  it("--dry-run previews without writing", async () => {
    await mkdir(join(projectsRoot, "acme", ".github", "workflows"), { recursive: true });
    await writeFile(
      registryPath,
      mkRegistry([
        { app_id: "acme", type: "venture", local_path: "acme/", infrastructure: { live_url: "https://acme.test" } },
      ]),
    );

    await runAdopt({ registryPath, projectsRoot, auto: true, dryRun: true, stdout: () => {} });

    // Neither file written.
    const manifestExists = await readFile(join(projectsRoot, "acme", ".verify.json"), "utf8")
      .then(() => true)
      .catch(() => false);
    const workflowExists = await readFile(join(projectsRoot, "acme", ".github", "workflows", "verify.yml"), "utf8")
      .then(() => true)
      .catch(() => false);
    expect(manifestExists).toBe(false);
    expect(workflowExists).toBe(false);
  });

  it("interactive mode respects operator 'n' decline", async () => {
    await mkdir(join(projectsRoot, "acme", ".github", "workflows"), { recursive: true });
    await writeFile(
      registryPath,
      mkRegistry([
        { app_id: "acme", type: "venture", local_path: "acme/", infrastructure: { live_url: "https://acme.test" } },
      ]),
    );

    await runAdopt({
      registryPath,
      projectsRoot,
      stdout: () => {},
      prompt: async () => "n",
    });

    const manifestExists = await readFile(join(projectsRoot, "acme", ".verify.json"), "utf8")
      .then(() => true)
      .catch(() => false);
    expect(manifestExists).toBe(false);
  });

  it("--project ID restricts to a single app", async () => {
    await mkdir(join(projectsRoot, "a", ".github", "workflows"), { recursive: true });
    await mkdir(join(projectsRoot, "b", ".github", "workflows"), { recursive: true });
    await writeFile(
      registryPath,
      mkRegistry([
        { app_id: "a", type: "venture", local_path: "a/", infrastructure: { live_url: "https://a.test" } },
        { app_id: "b", type: "venture", local_path: "b/", infrastructure: { live_url: "https://b.test" } },
      ]),
    );

    const report = await runAdopt({
      registryPath,
      projectsRoot,
      auto: true,
      onlyProject: "a",
      stdout: () => {},
    });
    expect(report.outcomes.map((o) => o.project_id)).toEqual(["a"]);
  });
});
