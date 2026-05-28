# Security Policy

## Supported versions

verify is in initial public release (v0.1.x). Security fixes land on the latest
minor of `main`. Older 0.x lines do not receive backports.

| Version | Supported |
|---------|-----------|
| 0.1.x   | yes       |
| < 0.1   | no        |

## Reporting a vulnerability

**Do not open a public GitHub issue for security reports.**

Use GitHub's private vulnerability reporting:

1. Go to https://github.com/rgsuarez/verify/security/advisories
2. Click "Report a vulnerability"
3. Fill in the advisory form with reproduction steps and impact analysis

If private reporting is unavailable for you, email the maintainer at
`richie@liquid.ai` with the subject line `[verify-security] <one-line summary>`.
PGP key on request.

## What to include

- A clear description of the issue and the affected component (check id, CLI
  surface, MCP tool, schema field).
- A minimal reproduction: manifest fragment, command line, expected vs actual.
- Impact: what an attacker can achieve, under what assumptions.
- Suggested remediation if you have one. Optional.

## What to expect

- Acknowledgement within 5 business days.
- A coordinated disclosure timeline negotiated with the reporter, defaulting to
  90 days from acknowledgement.
- Credit in the release notes if you want it. Anonymous reports are fine.

## Threat model

verify executes against URLs provided in a `.verify.json` manifest. It does not
ingest untrusted manifests by design; the manifest is treated as trusted
configuration authored by the consumer. In-scope concerns include:

- Secret leakage through evidence, logs, or report fields.
- Path traversal or arbitrary write in evidence handling.
- Bypasses of the gate contract (`exitCode === f(status)`).
- Injection vectors in `${ENV_VAR}` interpolation or any string substitution.
- Dependency vulnerabilities in shipped runtime dependencies.

Out of scope:

- Issues that require running an attacker-controlled `.verify.json` on the same
  workstation as a privileged account. That is a workstation-security issue,
  not a verify issue.
- Browser-engine vulnerabilities in upstream Playwright/Chromium. Report those
  to the relevant upstream project.
- Findings that depend on disabling the standard `suppressions[]` mechanism.

## Disclosure history

None yet.
