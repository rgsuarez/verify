# verify Playbooks

Per-site-type cookbooks for authoring `.verify.json` manifests. Each playbook
is a starting point. Copy, adapt, commit.

## 1. Static site (Next.js / Astro / Hugo / Eleventy / etc.)

Use this when:

- The site is statically exported (HTML + JS bundles + a CDN).
- One GA4 tag and optionally one Google Ads conversion tag.
- A handful of top-level routes, optionally a sitemap.
- One contact form (or none).

Worked example: `examples/static-site.verify.json`.

```json
{
  "version": "1",
  "project_id": "my-static-site",
  "envs": {
    "prod": { "base_url": "https://example.com" }
  },
  "routes": ["/", "/services", "/about", "/contact"],
  "viewports": ["desktop", "mobile"],
  "expectations": {
    "forbidden_text": ["{{", "undefined"],
    "cache_headers": {
      "hashed_min_max_age_seconds": 31536000,
      "unhashed_min_max_age_seconds": 3600
    }
  },
  "performance": {
    "lcp_ms": 4000,
    "cls": 0.1,
    "a11y_score": 90,
    "seo_score": 90
  }
}
```

Key fields:

- `forbidden_text` catches template-token leaks (`{{...}}`, literal `undefined`)
  and prior brand strings that should not appear post-rebrand.
- Multi-viewport (`desktop` + `mobile`) is essential for marketing surfaces;
  most regressions surface only at one width.
- Lighthouse thresholds in `performance` are the gate for Core Web Vitals.

Env vars used by this cookbook: none (the example is pure static HTML).

## 2. SPA with form / cookie authentication

Use this when:

- React / Vue / Solid / Svelte SPA.
- Either form-based or Cognito-style hosted login.
- Routes that only render post-authentication.

Worked example: `examples/spa-with-auth.verify.json`.

```json
{
  "version": "1",
  "project_id": "my-spa-app",
  "envs": {
    "prod": { "base_url": "https://app.example.com" }
  },
  "routes": ["/", "/login", "/about"],
  "auth": {
    "type": "form",
    "email": "${VERIFY_AUTH_EMAIL}",
    "password": "${VERIFY_AUTH_PASSWORD}",
    "login_url": "/login",
    "success_selector": "[data-testid=user-menu]",
    "persist_session": true,
    "protected_routes": ["/dashboard", "/account"]
  },
  "expectations": {
    "console_errors": {
      "enabled": true,
      "tier_by_stage": { "mount": "P0", "interaction": "P1", "warning": "P2" }
    }
  }
}
```

Key fields:

- `auth.persist_session: true` is the architectural fix that makes
  authenticated routes actually reach their post-login state. Without it, the
  orchestrator hits `/login` redirects and silently masks every mount-time
  exception on protected pages.
- `auth.protected_routes` lists routes that require authentication. Any path
  declared here that is not already in the top-level `routes[]` is
  auto-promoted into the effective route set, catching the "forgotten
  coverage" class.
- `auth.email` and `auth.password` accept `${ENV_VAR}` placeholders. Source
  these from your shell or CI secret store. The runner reads only
  `process.env`. Missing env var at runtime produces a clear ERROR with the
  variable name and field path.

Env vars used by this cookbook:

- `VERIFY_AUTH_EMAIL` - login email for the test account.
- `VERIFY_AUTH_PASSWORD` - login password for the test account.

## 3. E-commerce site with Stripe checkout (test mode)

Use this when:

- The site sells products or services.
- Stripe is the payment processor.
- You want a real test-mode purchase to drive on every deploy (zero cost,
  zero risk).

Worked example: `examples/ecommerce.verify.json`.

```json
{
  "version": "1",
  "project_id": "my-shop",
  "envs": {
    "prod": { "base_url": "https://shop.example.com" }
  },
  "routes": ["/", "/products/sample", "/checkout"],
  "expectations": {
    "canonical_hosts": ["shop.example.com"],
    "stripe": {
      "test_checkout": {
        "enabled": true,
        "route": "/checkout",
        "success_criterion": { "kind": "url", "value": "/thank-you" },
        "test_card": "success",
        "publishable_key": "${STRIPE_TEST_PUBLISHABLE_KEY}",
        "secret_key": "${STRIPE_TEST_SECRET_KEY}"
      }
    }
  }
}
```

Key fields:

- `stripe.test_checkout` auto-engages when `js.stripe.com` is loaded by the
  page. Set `enabled: false` to skip even when Stripe.js is detected.
- `success_criterion` accepts either `selector` (post-checkout DOM element)
  or `url` (post-checkout pathname).
- `test_card` selects from the documented Stripe test cards: `success`,
  `insufficient_funds`, `generic_decline`, `always_3ds`.
- `publishable_key` and `secret_key` accept `${ENV_VAR}` placeholders. Source
  them from your shell or CI secret store.

Env vars used by this cookbook:

- `STRIPE_TEST_PUBLISHABLE_KEY` - Stripe test-mode publishable key (`pk_test_...`).
- `STRIPE_TEST_SECRET_KEY` - Stripe test-mode secret key (`sk_test_...`).

## Cross-cutting tips

- **Visual regression is opt-in.** Set `visual_regression.enabled: true` and
  commit baselines under `.verify/baselines/`. Set
  `VERIFY_VISUAL_BASELINE_OS` if you run on more than one OS family.
- **Suppressions are explicit.** Every entry in `manifest.suppressions[]`
  requires a `reason` of at least 10 characters. There is no `--force` flag.
- **AI diagnosis is automatic** when `ANTHROPIC_API_KEY` (or Claude Max OAuth)
  is available in the run environment. Every FAIL gets a `diagnosis` block
  with `root_cause`, `suggested_fix`, `likely_file_paths`, and `confidence`.
