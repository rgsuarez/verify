# Contributing to verify

Thanks for your interest. verify is a post-deployment web QA gate. The bar
for contributions is high. The reward is that every accepted change benefits
every downstream consumer immediately.

## Code of conduct

Participation in this project is governed by `CODE_OF_CONDUCT.md`
(Contributor Covenant 2.1).

## Development setup

```bash
git clone https://github.com/rgsuarez/verify
cd verify
npm install
npx playwright install chromium
```

Required:

- Node 20 LTS or newer (`node --version`).
- npm (the repo uses npm; no pnpm workspace yet).
- Playwright Chromium (one-time install).

## Running checks locally

```bash
npm run lint          # eslint + prettier --check
npm run typecheck     # tsc --noEmit --strict
npm test              # vitest unit + integration (excludes e2e)
npm run test:e2e      # full Playwright e2e suite
npm run build         # regenerates dist/ and LICENSES/THIRD_PARTY_NOTICES.md
```

All of `lint`, `typecheck`, `test`, and `build` should pass before opening
a PR.

## Adding a new check

Checks are the most common contribution. The pattern is mature; do not
deviate without a strong reason.

1. Pick a stable kebab-case `id` for the check.
2. Author the check at `src/checks/<id>.ts`. Use
   `src/checks/console-errors.ts` as the reference implementation.
3. Export a `const check: Check = { id, run }` object. The `run` function
   must be pure and take `(ctx, manifest, route, viewport)`.
4. Register the check in `src/checks/registry.ts`.
5. Write fixture-based unit tests at `tests/unit/checks/<id>.test.ts`. The
   PASS, FAIL, SKIP, and ERROR paths should all be exercised.
6. If the check consumes a new manifest field, extend both
   `schemas/manifest.schema.json` (the public JSON Schema) AND the matching
   zod definition in `src/schemas.ts`. They must agree.
7. Update `docs/PLAYBOOKS.md` if the check is universally useful.
8. Run the full suite (`npm run lint && npm run typecheck && npm test`).

If your check needs check-specific configuration, that configuration belongs
under `expectations.<check_id>.*` in the manifest, not as a runner CLI flag.

## PR flow

1. Fork the repo and create a feature branch off `main`.
2. Make focused commits. Use conventional commit prefixes (`feat:`, `fix:`,
   `docs:`, `chore:`, `refactor:`, `test:`).
3. Sign your commits when possible (`git commit -S`).
4. Push the branch and open a pull request against `main`.
5. Fill out the PR template. The breaking-change and schema-impact checkboxes
   are load-bearing; both gate review.
6. CI runs lint, typecheck, and the unit + integration test suites.

## Schema changes

The v1 manifest and report schemas are the public contract. Treat them like
production wire formats:

- Adding a new optional field: backward-compatible, accepted in any minor.
- Renaming, removing, or changing the semantic of an existing field:
  breaking, requires a major version bump and a migration doc.

If you are unsure whether your change is breaking, open an issue first.

## Reporting bugs

Use the bug-report issue template at `.github/ISSUE_TEMPLATE/bug-report.md`.
Include:

- Node version (`node --version`), OS, verify version.
- Relevant excerpts from `report.json` and `.verify.json`.
- Reproduction steps.

For security vulnerabilities, see `SECURITY.md` rather than opening a public
issue.

## Asking for help

Open a GitHub discussion before filing an issue if you are unsure whether
something is a bug, a feature, or already-supported behavior.
