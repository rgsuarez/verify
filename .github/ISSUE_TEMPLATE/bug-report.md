---
name: Bug report
about: A check produced the wrong result, the runner crashed, or behavior deviates from the documented contract.
title: "bug: <one-line summary>"
labels: ["bug"]
assignees: []
---

## What happened

A clear, concise description of the unexpected behavior.

## What you expected

What the documented contract (README, schema, or check docs) implied should happen.

## Reproduction

Minimum required:

- `verify` version: `npx verify --version`
- Node version: `node --version`
- OS and version: macOS 14.x / Ubuntu 22.04 / Windows 11 / etc.
- Browser channel: chromium (default), or a non-default channel.

```bash
# Exact command(s) you ran
npx verify run --env prod
```

```jsonc
// Relevant excerpt from .verify.json (omit secrets, leave ${ENV_VAR} placeholders intact)
{
  "version": "1",
  "project_id": "..."
}
```

```jsonc
// Relevant excerpt from report.json (under runs/<project>/<env>/latest/report.json).
// Trim screenshots and large evidence; keep the failing check entry and summary.
{
  "status": "...",
  "checks": [
    {
      "id": "...",
      "status": "FAIL",
      "issues": []
    }
  ]
}
```

## Logs

Paste any stderr output from the run. If the runner crashed, include the stack
trace.

## Diagnosis evidence (optional)

If `ANTHROPIC_API_KEY` was available, paste the `diagnosis` block from the
failing check.

## Anything else

Workarounds you tried, related issues, suspected root cause.
