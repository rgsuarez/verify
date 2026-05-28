// Minimal stdio MCP server exposing verify_run / verify_get_latest_report /
// verify_list_runs / verify_update_baselines.
//
// Phase 1 slice: only verify_run and verify_get_latest_report are fully wired.
// The remaining two are stubbed with a NotImplemented response — they land in
// the Phase 1 fan-out pass.

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { runOnce } from "../runner/orchestrator.js";
import { ReportSchema } from "../schemas.js";
import { createLogger } from "../util/logger.js";

export async function startMcpServer(): Promise<void> {
  const server = new Server({ name: "verify", version: "0.1.0" }, { capabilities: { tools: {} } });
  const logger = createLogger({ stream: "none" });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "verify_run",
        description:
          "Execute verify against the manifest at the given path (or ./.verify.json). Returns the full v1 report.",
        inputSchema: {
          type: "object",
          properties: {
            manifest_path: {
              type: "string",
              description: "Absolute or cwd-relative path to .verify.json. Defaults to ./.verify.json.",
            },
            env: { type: "string", description: "Environment key from manifest.envs. Defaults to 'prod'." },
          },
        },
      },
      {
        name: "verify_get_latest_report",
        description: "Read runs/<project_id>/latest/report.json and return it.",
        inputSchema: {
          type: "object",
          required: ["project_id"],
          properties: {
            project_id: { type: "string" },
            project_root: { type: "string", description: "Defaults to cwd." },
          },
        },
      },
      {
        name: "verify_list_runs",
        description: "List prior runs for a project_id with timestamps, statuses, and fingerprints.",
        inputSchema: {
          type: "object",
          required: ["project_id"],
          properties: {
            project_id: { type: "string" },
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
        },
      },
      {
        name: "verify_update_baselines",
        description:
          "Capture/update visual baselines for specified routes. Human approval implied — do not call unattended.",
        inputSchema: {
          type: "object",
          required: ["project_id"],
          properties: {
            project_id: { type: "string" },
            routes: { type: "array", items: { type: "string" } },
          },
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    try {
      switch (name) {
        case "verify_run": {
          const manifestPath =
            typeof args["manifest_path"] === "string" ? args["manifest_path"] : resolve(process.cwd(), ".verify.json");
          const env = typeof args["env"] === "string" ? args["env"] : "prod";
          const outcome = await runOnce({
            manifestPath,
            env,
            projectRoot: process.cwd(),
            logger,
          });
          return { content: [{ type: "text", text: JSON.stringify(outcome.report, null, 2) }] };
        }
        case "verify_get_latest_report": {
          const projectId = String(args["project_id"]);
          const root = typeof args["project_root"] === "string" ? args["project_root"] : process.cwd();
          const path = resolve(root, "runs", projectId, "latest", "report.json");
          const raw = await readFile(path, "utf8");
          const parsed = ReportSchema.safeParse(JSON.parse(raw));
          if (!parsed.success) {
            return {
              content: [{ type: "text", text: `report at ${path} failed schema validation: ${parsed.error.message}` }],
              isError: true,
            };
          }
          return { content: [{ type: "text", text: JSON.stringify(parsed.data, null, 2) }] };
        }
        case "verify_list_runs":
        case "verify_update_baselines":
          return {
            content: [
              { type: "text", text: `tool '${name}' is scaffolded but not yet implemented in Phase 1 vertical slice` },
            ],
            isError: true,
          };
        default:
          return { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true };
      }
    } catch (err: unknown) {
      return {
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        isError: true,
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
