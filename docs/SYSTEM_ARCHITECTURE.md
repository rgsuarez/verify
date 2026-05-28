# verify System Architecture

This doc describes the runtime topology, the public contracts, and the
extension points. It is the reference for contributors authoring new checks
and for operators integrating verify into CI pipelines.

## High-level diagram

```
+------------------------------------------------------------------+
|  Consumer project (any repo with a deployed web surface)         |
|  +-- .verify.json                  (manifest, public API)        |
|  +-- .verify/baselines/            (visual baselines, committed) |
|  +-- .github/workflows/verify.yml  (CI integration, optional)    |
+--------------------------------+---------------------------------+
                                 |
                                 |  npx verify run --env prod
                                 v
+------------------------------------------------------------------+
|  verify runtime                                                  |
|                                                                  |
|  bin/verify -> dist/cli.js                                       |
|    init    scaffold .verify.json with defaults                   |
|    run     orchestrator -> checks -> evidence -> report          |
|    diff    compare two runs                                      |
|    mcp     stdio MCP server (drop-in for AI agents)              |
|                                                                  |
|  Pipeline:                                                       |
|    load .verify.json                                             |
|    -> zod-validate against v1 schema                             |
|    -> resolve ${ENV_VAR} placeholders from process.env           |
|    -> launch Playwright (chromium by default)                    |
|    -> per viewport: new BrowserContext                           |
|    -> per route: parallel check dispatch                         |
|    -> aggregate CheckResult[] -> compute fingerprint             |
|    -> write report.json + evidence under runs/<project>/<ts>/    |
|    -> exit 0 (PASS / PASS_WITH_WARNINGS), 1 (FAIL), 2 (ERROR)    |
+------------------------------------------------------------------+
```

Reports and artifacts:

```
runs/<project>/<env>/<ISO-timestamp>/
  report.json            (immutable, v1 schema)
  screenshots/           (per route x viewport)
  traces/                (Playwright .zip traces)
  hars/                  (network archives)
  lighthouse/            (Lighthouse JSON per route)
runs/<project>/<env>/latest -> symlink to the most recent run
```

## The `.verify.json` manifest contract

The manifest is the public API. The full JSON Schema lives in
`schemas/manifest.schema.json` and the matching zod definition in
`src/schemas.ts`. The shape is frozen at version `"1"`; any breaking change
is a major version event and ships with a migration doc.

Required fields:

- `version`: literal `"1"`.
- `project_id`: stable identifier, lowercase + hyphens.
- `envs`: at least one named environment with a `base_url`.
- `routes`: at least one route path beginning with `/`.

Common optional blocks: `expectations`, `auth`, `forms`, `performance`,
`visual_regression`, `crawl`, `diagnosis`, `timeouts`, `api`,
`tier_overrides`, `suppressions`. See `schemas/manifest.schema.json` for the
authoritative shape and `docs/PLAYBOOKS.md` for worked examples.

Any string field accepts `${ENV_VAR}` interpolation. See the Secrets section
below.

## The `report.json` wire contract

The report is the wire protocol that consumers (humans, agents, CI) act on.
The full JSON Schema lives in `schemas/report.schema.json` and the matching
zod definition in `src/schemas.ts`. The shape is frozen at version `"1"`.

The top-level fields are:

- `version`: literal `"1"`.
- `project_id`, `env`, `started_at`, `ended_at`, `duration_ms`.
- `status`: one of `PASS`, `PASS_WITH_WARNINGS`, `FAIL`, `ERROR`.
- `summary`: aggregate counters (`checks_run`, `checks_passed`,
  `checks_failed`, `checks_error`, `checks_skipped`, `routes_checked`,
  `viewports_checked`, optional `failed_by_tier`, `gate_tripped`,
  `tolerated_warnings`).
- `checks[]`: one entry per check executed. Each carries `id`, `status`,
  optional `tier`, `issues[]`, `evidence{}`, `duration_ms`, optional
  `diagnosis{}`.
- `fingerprint`: deterministic string of the form
  `verify:<project_id>:<env>:<sorted comma-joined FAILed check ids>`. Empty
  string after the last colon when there are no FAILed checks.
- `artifacts_dir`: absolute path to the run's evidence directory.

## Coherence contract (exit code vs. status)

Exit code and `report.status` always agree. They are the same gate decision
reported two ways.

| Exit | `report.status` | Meaning |
|------|-----------------|---------|
| 0 | PASS | Every check PASSed or SKIPped. |
| 0 | PASS_WITH_WARNINGS | Some checks FAILed, but all fell below `--fail-on-tier` (or were downgraded via `tier_overrides`). The consumer-declared gate passed. |
| 1 | FAIL | At least one blocking FAIL. The consumer-declared gate tripped. |
| 2 | ERROR | The runner itself failed to complete (invalid manifest, Playwright crash, etc.). |

This contract is pinned at two test boundaries:

1. `tests/unit/exit-code-coherence.test.ts`: exhaustive matrix over (tier x
   gate) for the `deriveStatus` / `deriveExitCode` functions.
2. `tests/integration/cli-exit-code-coherence.test.ts`: spawns the compiled
   CLI and asserts the process exit code matches `report.status` row by row.

## Check authoring

Every check lives in a single file under `src/checks/`. The interface lives
in `src/checks/types.ts`:

```typescript
export interface Check {
  id: string;
  viewport_agnostic?: boolean;
  requires?: Array<"auth" | "network" | "console" | "lighthouse">;
  run(
    ctx: CheckContext,
    manifest: Manifest,
    route: string,
    viewport: Viewport,
  ): Promise<CheckResult>;
}
```

Conventions:

- Filename is the check id in kebab-case: `console-errors.ts` exports
  `console-errors`.
- The exported `run` is a pure function: it reads from the provided context
  and returns a `CheckResult`. No globals. No cross-check state.
- Throw to fail. The orchestrator catches per-check, logs the stack trace,
  and stamps `status: "ERROR"` on that single check. The run continues.
- Attach evidence by writing files under `ctx.evidenceDir` and recording the
  relative path in `result.evidence`.

Reference implementation: `src/checks/console-errors.ts`.

When adding a new check:

1. Author the file under `src/checks/<id>.ts`.
2. Register it in `src/checks/registry.ts`.
3. Write fixture-based unit tests in `tests/unit/checks/<id>.test.ts`.
4. Extend `schemas/manifest.schema.json` and `src/schemas.ts` if the check
   reads new manifest fields. The JSON Schema is the public contract; the
   zod schema is the in-memory shape. Both must agree.
5. Update `docs/PLAYBOOKS.md` if the check is universally relevant.

## Secret resolution

verify does not bundle a secrets backend. Manifest string fields support
`${ENV_VAR}` interpolation against `process.env`. The resolver lives at
`src/secrets/resolver.ts`.

Rules:

- `${NAME}` is replaced with `process.env.NAME` at runtime. Only uppercase
  identifiers starting with a letter or underscore qualify.
- `$${NAME}` is an escape: collapses to the literal `${NAME}` post-expand.
- Lowercase or other shell-style sequences (`$foo`, `${foo}`) pass through
  verbatim.
- Missing env var produces a structured `SecretResolutionError` with the
  variable name and the JSON path of the offending field. The orchestrator
  surfaces this as `status: "ERROR"`.

Three consumer patterns:

```bash
# inline
VERIFY_AUTH_EMAIL=user@example.com npx verify run --env prod

# sourced
set -a
source ./secrets.env
set +a
npx verify run --env prod

# wrapper (dotenv-cli)
npm i -D dotenv-cli
npx dotenv-cli -e .env.local -- npx verify run --env prod
```

verify itself does not read `.env` files.

## MCP server

`verify mcp` is a stdio MCP server. AI agents wire it into their `.mcp.json`
configuration. Tools exposed:

| Tool | Input | Output |
|------|-------|--------|
| `verify_run` | `{ manifest_path?, env? }` | full `Report` (matches `schemas/report.schema.json`) |
| `verify_get_latest_report` | `{ project_id }` | the most recent `Report` |
| `verify_list_runs` | `{ project_id, limit? }` | array of run summaries |
| `verify_update_baselines` | `{ project_id, routes? }` | `{ updated: string[] }` |

A drop-in template lives at `templates/mcp/verify.mcp.json`. The report
shape is the contract: lock it, respect it.

## Failure modes

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `verify run` hangs on navigation | A consent banner is blocking and no `consent.selector` is set | Declare `consent.selector` and `consent.wait_ms` |
| `ga4-firing` FAILs when the tag is provably there | Consent banner is dismissed AFTER the network scan window | Declare a `consent` block with `selector` + `wait_ms` |
| `visual-regression` flakes | Font smoothing or subpixel differences across machines | Raise `visual_regression.threshold` or add `mask_selectors` over dynamic regions |
| `auth-flow` returns an error fetching credentials | A required `${ENV_VAR}` is missing | Export the variable named in the error message |
| `verify mcp` exits immediately | stdio MCP only responds to a connected client | Test with `npx @modelcontextprotocol/inspector npx verify mcp` |
| `lighthouse` check times out | Lighthouse CLI not installed | `npm i -g lighthouse` or use the bundled path; check the source for the flag |
| Status is PASS but evidence shows a real failure | A `suppressions[]` entry is hiding it | Inspect `report.summary.tolerated_warnings` and the matching `suppressions[]` entry. Remove the entry to surface the finding. |

## Schema evolution policy

- Both JSON Schemas are frozen at v1 since the second check landed.
- Additive changes (new optional fields) are accepted in any minor release.
- Renames, removals, or semantic changes require a major version bump and a
  migration doc.
- Every release of verify round-trips the example manifests through both the
  JSON Schema and the zod mirror to catch drift before publish.
