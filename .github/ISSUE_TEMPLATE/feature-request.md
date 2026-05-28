---
name: Feature request
about: Propose a new check, manifest field, CLI flag, or report-shape addition.
title: "feat: <one-line summary>"
labels: ["enhancement"]
assignees: []
---

## What problem does this solve

Describe the deploy-time risk, regression class, or workflow gap that this
proposal addresses. Concrete examples beat abstractions.

## Proposed design

If this is a **new check**, fill in:

- **Check id:** kebab-case, stable forever once shipped.
- **Category:** universal (every consumer benefits) or expectation-driven
  (consumers opt in via manifest).
- **Inputs:** manifest fields the check reads (extend `expectations.<id>.*` if
  expectation-driven).
- **Failure conditions:** what counts as FAIL vs PASS vs SKIP.
- **Evidence:** what artifacts the check writes on FAIL (screenshot, trace,
  HAR excerpt, log lines).
- **Tier:** P0 / P1 / P2 / P3 default and rationale.

If this is a **manifest or report change**, fill in:

- **Field name and path:** e.g., `manifest.expectations.cors.preflight_required`.
- **Type and shape:** TypeScript-style or JSON Schema snippet.
- **Default:** what the runner does when the field is absent.
- **Compatibility:** additive (new optional field) or breaking (rename,
  semantic change, removal). Breaking changes require a major version.

If this is a **CLI or MCP surface**, fill in:

- Surface and flag name.
- Behavior summary.
- Why this belongs in the runner rather than a wrapper script.

## Who benefits

Name at least one concrete consumer pattern. "Static Next.js sites with
contact forms" beats "every web app."

## Alternatives considered

Workarounds you tried. Why they were insufficient.

## Willing to send a PR?

- [ ] Yes
- [ ] Yes, with guidance
- [ ] No
