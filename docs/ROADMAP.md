# verify Roadmap

This roadmap reflects the public direction. Priorities shift with community
feedback; file an issue or open a discussion to propose changes.

## v0.1.0 (current)

Initial public release.

- 30 production-grade checks (console errors, network, resources, SEO,
  GA4 / Google Ads firing, broken links, canonical host, Lighthouse, visual
  regression, form submission, auth flow, CSP, robots/sitemap, accessibility,
  bundle size, cache headers, CORS, dependency CVE, retire.js, security
  headers, third-party resilience, Stripe checkout test/live, signing-ceremony
  happy-path, API contract).
- Single-manifest contract (`.verify.json`) zod-validated against a frozen v1
  schema.
- Frozen wire-protocol report (`report.json`) v1 with exit-code / status
  coherence (`exitCode === f(status)`).
- AI-diagnosed failures (Anthropic API or Claude Max OAuth) attached to each
  FAIL.
- Zero-config smoke mode (`verify run <url>`).
- MCP server for AI-agent integration (`verify mcp`).

## v0.2.0+ candidates

These are openly proposed. Order and inclusion depend on issues filed and PRs
received.

- Broader cross-platform support for visual regression (Linux + Windows
  baselines on parity with macOS).
- Additional check types driven by GitHub issues (request a check by opening
  an issue with the `proposed-check` label).
- Public registry publication of the package, once API surfaces stabilize from
  community usage.
- SARIF v2.1.0 export for ingestion by GitHub Code Scanning.
- More opinionated CI templates (`init --with-ci`) per provider (GitHub
  Actions, GitLab CI, CircleCI).
- Richer Stripe lifecycle coverage (subscription happy-path, refund happy-path
  under explicit opt-in).

## How to influence the roadmap

- File a GitHub issue with the `proposed-check`, `enhancement`, or `bug`
  label.
- Open a discussion to scope a larger idea before opening a PR.
- Send pull requests; the project welcomes contributions that match the
  founding principles (see `README.md` and `CONTRIBUTING.md`).

## Founding principles (these do not change without a major version)

1. The manifest and report schemas are the public contract. v1 is frozen;
   breaking changes are major-version events.
2. The runner is a hard gate. No bypass flags. Unwanted signals require
   explicit `suppressions[]` entries with a dated reason.
3. Checks are pure functions. One file, one function. No globals, no
   cross-check state.
4. Every check ships evidence (screenshots, traces, HARs).
5. The report is designed for AI agents and CI alike.
6. Adding a universal check benefits every consumer immediately.
