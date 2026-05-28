# verify

> Post-deployment web QA gate. Single manifest. Frozen report contract. AI-diagnosed failures.

[![CI](https://github.com/rgsuarez/verify/actions/workflows/ci.yml/badge.svg)](https://github.com/rgsuarez/verify/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)

`verify` is the hard gate between deploy and done. Drop a `.verify.json` manifest into any project, run `verify run`, and get back a machine-readable report covering console errors, GA4 firing, broken links, unrendered template tokens, SEO metadata, accessibility, Lighthouse budgets, visual regressions, form submissions, authenticated flows, Stripe checkout, security headers, CSP violations, dependency CVEs, and more.

Exit code 0 means PASS. Exit code 1 means FAIL. Exit code 2 means the runner could not complete. CI consumes that.

## Install

Install directly from this GitHub repo. The `prepare` script builds `dist/` on install, so you get a working `verify` binary out of the box:

```bash
npm install -D github:rgsuarez/verify
```

Or, for contributors and inspection-first installs:

```bash
git clone https://github.com/rgsuarez/verify
cd verify
npm install
```

`verify` is not published to the npm registry. The GitHub repo is the canonical distribution.

## Quick start

```bash
# 1. Install (see above).
# 2. Scaffold a manifest:
npx verify init

# 3. Edit .verify.json so envs.prod.base_url points at your site.

# 4. Run:
npx verify run --env prod
# writes runs/<project>/<env>/<timestamp>/report.json, exits 0 on PASS
```

For ad-hoc smoke checks without a manifest:

```bash
npx verify run https://playwright.dev --fail-on-tier P0
```

That synthesizes a minimal manifest in memory: universal checks, root path, desktop and mobile viewports. `--fail-on-tier P0` tolerates non-critical findings (P1 and below) so the smoke exits 0 with `report.status: PASS_WITH_WARNINGS` against a third-party site. Drop the flag to run the default gate (any FAIL trips exit 1).

## Exit code and report.status coherence

Exit code and `report.status` are the same decision reported two ways. They cannot disagree.

| Exit | `report.status` | Meaning | What to do |
|------|-----------------|---------|------------|
| **0** | `PASS` | Every check PASSed or SKIPped. | Done. |
| **0** | `PASS_WITH_WARNINGS` | Some checks FAILed but all fell below `--fail-on-tier`. Consumer gate passed. | Done. Tolerated warnings are listed in the report. |
| **1** | `FAIL` | At least one blocking FAIL. | Read the briefing, act on AI diagnosis, fix at root cause, rerun. |
| **2** | `ERROR` | The runner itself could not complete (manifest invalid, browser crashed, missing env var). | Investigate `report.summary.errors`. Not your site, the runner. |

Pinned by unit tests (`tests/unit/exit-code-coherence.test.ts`) that exhaustively cover the (tier x gate) matrix and by integration tests (`tests/integration/cli-exit-code-coherence.test.ts`) that spawn the compiled CLI and assert process exit code matches `report.status`.

`--fail-on-tier P1` tolerates P2/P3/P4 failures without hiding them. Tolerated warnings appear in `report.summary.tolerated_warnings`.

## What it checks

<details>
<summary>30+ checks across security, performance, SEO, analytics, payment, accessibility, auth, visual regression</summary>

**Universal (every consumer gets these):**

- `console-errors` and `console-errors-stack` (mount/interaction/warning tiers, source-map resolved)
- `network-errors` (4xx/5xx on main document and same-origin)
- `resource-404` (images, CSS, JS, favicons)
- `unrendered-tokens` (`{{var}}`, `${...}`, literal undefined leaking into visible text)
- `mixed-content` (`http://` on `https://` pages)
- `seo-meta` (title, description, canonical, OG tags, JSON-LD)
- `broken-links` (same-origin crawl at declared rate)
- `canonical-host` (canonical URL host matches allowlist)
- `csp-violations` (surfaced from console)
- `robots-sitemap` (`/robots.txt` and `/sitemap.xml` present and well-formed)
- `accessibility` (axe-core)
- `security-headers` (HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, CSP)
- `cache-headers` (Cache-Control on static assets; hashed vs unhashed)
- `bundle-size` (per-asset budgets)
- `cors-config` and `cors-preflight`
- `dependency-cve` (OSV.dev, when `package-lock.json` is present)
- `retire-js` (frontend JS library CVE scan)
- `third-party-resilience` (opt-in: block each cross-origin script, confirm critical selector still renders)

**Expectation-driven (declared per project in `.verify.json`):**

- `ga4-firing` (intercepts `/collect?v=2`, matches `tid`)
- `google-ads-firing` (`AW-` tag verification)
- `forbidden-text` and `required-text`
- `form-submission` (fill, submit, assert post-submit state)
- `auth-flow` (Cognito or form login; credentials from `${ENV_VAR}` interpolation)
- `lighthouse` (LCP, CLS, TBT, a11y, SEO, performance)
- `visual-regression` (per route x viewport, baseline diff PNG on failure)
- `stripe-checkout-test` (auto-engages on `js.stripe.com` detection; drives a real test-mode payment)
- `stripe-checkout-live` (opt-in real charge plus immediate refund, requires `--allow-live-payments`)
- `signing-ceremony-happy-path` (e-signature flow)
- `api-contract` (OpenAPI conformance)

**Orchestrator level (automatic):**

- Multi-viewport (desktop 1280x720, mobile 390x844)
- Regression detection (tags the run when previous PASS becomes current FAIL)
- JUnit XML output (`--junit report.xml`)
- AI diagnosis on every FAIL when `ANTHROPIC_API_KEY` or Claude Max OAuth is available

</details>

## AI-diagnosed failures

When `ANTHROPIC_API_KEY` is set (or Claude Max OAuth is configured), every FAILing check carries a structured diagnosis on the report:

```json
{
  "id": "console-errors",
  "status": "FAIL",
  "diagnosis": {
    "root_cause": "...",
    "suggested_fix": "...",
    "likely_file_paths": ["src/components/Header.tsx"],
    "confidence": 0.82,
    "cost_usd": 0.0034
  }
}
```

Use it as the fix signal in your CI pipeline. `report.summary.diagnosis_total_cost_usd` attributes spend per deploy:

```bash
jq '.summary.diagnosis_total_cost_usd // 0' runs/<project>/<env>/latest/report.json
```

## Secrets

Secret values flow through `${ENV_VAR}` interpolation in any manifest string field. The runner never reads `.env` files; secret resolution is pure `process.env` lookup. Three consumer patterns:

```bash
# Inline:
VERIFY_AUTH_EMAIL=user@example.com VERIFY_AUTH_PASSWORD=secret \
  npx verify run --env prod

# Sourced env file:
set -a; source ./secrets.env; set +a
npx verify run --env prod

# Your own dotenv wrapper:
npm install -D dotenv-cli
npx dotenv-cli -e .env.local -- npx verify run --env prod
```

In your manifest:

```jsonc
{
  "auth": {
    "type": "form",
    "email": "${VERIFY_AUTH_EMAIL}",
    "password": "${VERIFY_AUTH_PASSWORD}",
    "login_url": "/login",
    "success_selector": "[data-testid=dashboard]"
  }
}
```

Missing env vars surface as `report.status: ERROR` with the variable name and manifest path.

## verify vs other tools

| Tool | Position |
|------|----------|
| **verify** | Post-deploy gate. Single manifest. Frozen report. 30+ checks. AI diagnosis. MIT, OSS. |
| Lighthouse CI | Performance + a11y + SEO budgets. Narrower scope. Excellent for those axes. |
| Checkly | SaaS synthetic monitoring with dashboard + alerting. Recurring cost. Different model. |
| Playwright Test | E2E test framework, not a deploy gate. Bring your own checks. |
| Pa11y | Accessibility only. |

Run them together if it makes sense for your stack. `verify` is the deploy-time gate, not the daily-driver test framework.

## Examples

Worked manifests:

- [`examples/static-site.verify.json`](examples/static-site.verify.json) - static site (Next.js / Astro / Hugo / etc.)
- [`examples/spa-with-auth.verify.json`](examples/spa-with-auth.verify.json) - SPA with form or Cognito auth
- [`examples/ecommerce.verify.json`](examples/ecommerce.verify.json) - e-commerce with Stripe checkout (test mode)

## Documentation

- [`docs/ROADMAP.md`](docs/ROADMAP.md) - what is shipping next, how to influence it
- [`docs/PLAYBOOKS.md`](docs/PLAYBOOKS.md) - cookbooks per site type
- [`docs/SYSTEM_ARCHITECTURE.md`](docs/SYSTEM_ARCHITECTURE.md) - runner internals, check authoring, schema contract

## MCP server

Drop into any MCP-aware agent's `.mcp.json`:

```json
{
  "mcpServers": {
    "verify": {
      "command": "npx",
      "args": ["-y", "github:rgsuarez/verify", "mcp"]
    }
  }
}
```

Exposes `verify_run`, `verify_get_latest_report`, `verify_list_runs`, `verify_update_baselines`.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). New checks are one file under `src/checks/`. Reference pattern: `src/checks/console-errors.ts`. PRs welcome.

Security issues: see [`SECURITY.md`](SECURITY.md) for the private reporting channel.

Code of conduct: [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

## License

MIT. See [`LICENSE`](LICENSE).
