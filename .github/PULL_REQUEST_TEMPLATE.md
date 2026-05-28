# Summary

<!-- One or two sentences. What changed and why. -->

# Type of change

- [ ] New check (`src/checks/<id>.ts` + registry + unit test)
- [ ] Bug fix
- [ ] Schema change (manifest or report)
- [ ] CLI or MCP surface change
- [ ] Documentation
- [ ] Build / CI / dev tooling
- [ ] Other (describe):

# Schema impact

The v1 manifest and report schemas are the public wire contract. Treat them
like production protocols.

- [ ] No schema change.
- [ ] Additive only (new optional field, default preserves existing behavior).
- [ ] **Breaking** (rename, removal, semantic change). Requires a major
      version bump and a migration doc. Justify below.

If breaking, link the issue where the change was discussed:

# Test plan

- [ ] `npm run lint` passes.
- [ ] `npm run typecheck` passes.
- [ ] `npm test` passes (unit + integration).
- [ ] If a new check: fixture-based unit test exercises PASS, FAIL, SKIP, and
      ERROR paths.
- [ ] If a schema change: example manifests under `examples/` updated;
      examples-validate integration test passes.
- [ ] If the change affects user-facing behavior: `README.md` and/or
      `docs/PLAYBOOKS.md` updated.

# Reviewer checklist

- [ ] Check follows the one-file-one-function pattern, mirrors
      `src/checks/console-errors.ts`.
- [ ] No `--force`, `--skip`, or silent-bypass flag added.
- [ ] Suppressions, if any, are explicit in the manifest with `reason`.
- [ ] No secrets, credentials, or internal hostnames added to code, tests,
      examples, or commit messages.

# Notes for release

<!-- Anything the release notes should mention. -->
