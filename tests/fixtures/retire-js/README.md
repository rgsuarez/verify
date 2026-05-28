# retire-js Fixtures

Static HTML fixtures used by future end-to-end (Playwright) tests for the
`retire-js` check. Unit tests at `tests/unit/checks/retire-js.test.ts` mock
the underlying `retire-scan` utility and do **not** load these files.

## Files

- `jquery-1.7.html` — Loads jQuery 1.7.0 from `code.jquery.com` (canonical
  jQuery CDN). retire.js's signature DB matches this exact version against
  multiple CVEs (CVE-2012-6708, CVE-2015-9251, CVE-2020-11022). Used to
  exercise the FAIL path.
- `jquery-3.7.html` — Loads jQuery 3.7.1 (current). Detected as a
  library but with zero vulnerabilities. Exercises the PASS path.

## Why CDN-loaded, not bundled?

Bundling the minified jQuery files would add ~150KB of binary noise to the
repo for fixtures that change rarely. The CDN is canonical, version-pinned
in the URL, and accessible during e2e runs. Network failure during e2e is
acceptable — the unit tests provide deterministic coverage.

If e2e flake from network conditions becomes a problem, snapshot the
specific minified files at `tests/fixtures/retire-js/jquery-1.7.0.min.js`
etc. and switch the `<script src>` to `./jquery-1.7.0.min.js`.

## Licensing

jQuery is MIT-licensed. Loading from CDN at test time and (if ever
bundled) committing the minified script under `tests/fixtures/` is
permitted under MIT — the LICENSE header inside the minified file
suffices for attribution.
