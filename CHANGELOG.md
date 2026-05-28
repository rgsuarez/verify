# Changelog

## v0.1.0 - 2026-05-27

Initial public release.

### About

`@rgsuarez/verify` is the public OSS release of a post-deployment web QA gate.
v0.1.0 is forked clean from an internal predecessor: no proprietary control-plane
coupling, no internal infrastructure dependencies, MIT licensed, designed for any
project's CI pipeline.

### Features

- 30 production-grade checks: console errors, network errors, resource 404s,
  unrendered template tokens, mixed content, SEO metadata, GA4 / Google Ads
  firing, broken links, canonical host, Lighthouse budgets, visual regression,
  form submission, auth flow, CSP violations, robots/sitemap, accessibility
  (axe-core), bundle size, cache headers, CORS config + preflight, dependency
  CVE (retire.js), security headers, third-party resilience, Stripe checkout
  test/live, signing-ceremony happy-path, API contract.
- Single-manifest contract: `.verify.json` (zod-validated against frozen v1 schema).
- Frozen wire-protocol report: `report.json` (v1 schema). Exit code and
  `report.status` coherence: 0 = PASS / PASS_WITH_WARNINGS, 1 = FAIL, 2 = ERROR.
- AI-diagnosed failures: each FAIL carries `{ root_cause, suggested_fix,
  likely_file_paths, confidence }` when `ANTHROPIC_API_KEY` or Claude Max
  OAuth is available.
- Zero-config smoke mode: `verify run <url>` synthesizes a minimal manifest
  in memory.
- MCP server (`verify mcp`): drop-in for any MCP-aware AI agent.
- Cross-platform: macOS, Linux, Windows. Visual regression baselines are
  OS-family-pinned (opt-in via `VERIFY_VISUAL_BASELINE_OS`).

### Secrets

Secret values flow through `${ENV_VAR}` interpolation in manifest string fields.
No bundled secrets backend. Use your shell, your CI provider's secret store,
or your own dotenv wrapper.

### Installation

`npm install -D github:rgsuarez/verify` (npm fetches the GitHub repo and runs
`prepare` to build `dist` automatically). Or for contributors / inspection
installs: `git clone https://github.com/rgsuarez/verify && cd verify && npm install`.

### Breaking changes (for anyone migrating from an internal predecessor)

This release intentionally removes proprietary control-plane integration that
existed in a predecessor distribution. Removed or changed surfaces:

| Surface | Status | Migration |
|---|---|---|
| `manifest.vantage` block | REMOVED | Use your platform's incident system directly (GitHub Issues via gh CLI, PagerDuty webhooks, etc.) on exit code 1. |
| `report.vantage` block | REMOVED | Consume `report.status` and `report.summary` instead. |
| `verify schedule` subcommand | REMOVED | Use cron, GitHub Actions schedule:, or your platform's scheduler. |
| `verify run --no-vantage` flag | REMOVED | No replacement needed. |
| `verify doctor --vantage-url` flag | REMOVED | No replacement needed. |
| `manifest.auth.secret_labels.{email, password}` | REPLACED | Use `auth.email` and `auth.password` containing `${ENV_VAR}` placeholders. |
| `manifest.expectations.stripe.*_secret_label` (secret_key, automation_card, publishable_key) | REPLACED | Use direct field names (`secret_key`, `automation_card`, `publishable_key`) with `${ENV_VAR}` placeholders. |
| MCP `verify_run` tool `no_vantage` arg | REMOVED | No replacement needed. |
| Stripe-live refund-failure behavior | CHANGED | Was: silent SEV-1 incident raise to a vault control plane (swallowed if the vault was down). Now: structured error to stderr plus non-zero exit plus `report.status: ERROR`. Failures cannot be silent. |
| `VANTAGE_TOKEN`, `VANTAGE_URL`, `VANTAGE_TOKEN_PATH`, `~/.vantage/token` | REMOVED | Tool runs with zero infrastructure credentials. |

Exit codes, `report.status`, `report.checks[*].status`, and the JSON schema
shape for non-Vantage fields are unchanged from the predecessor. The coherence
contract (`exitCode === f(status)`) is preserved.

### New surfaces

- `verify run <url>` zero-config smoke mode (no manifest required).
- `${ENV_VAR}` interpolation universal mechanism in any manifest string field.
- Three worked examples: `examples/static-site.verify.json`, `examples/spa-with-auth.verify.json`, `examples/ecommerce.verify.json`.

### Installation path change

Installation moves from an npm registry distribution (predecessor) to
GitHub-only (this release: `npm install -D github:rgsuarez/verify` or `git clone`).
The `prepare` script in `package.json` builds `dist` automatically on install.
