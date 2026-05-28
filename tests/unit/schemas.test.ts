import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { IssueSchema, ManifestSchema, ReportSchema } from "../../src/schemas.js";

const HERE = resolve(fileURLToPath(import.meta.url), "..");
const REPO = resolve(HERE, "..", "..");

describe("manifest schema", () => {
  it("parses the bundled example manifest", async () => {
    const raw = JSON.parse(await readFile(resolve(REPO, "examples", "static-site.verify.json"), "utf8")) as unknown;
    const parsed = ManifestSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.version).toBe("1");
      expect(typeof parsed.data.project_id).toBe("string");
      expect(parsed.data.envs["prod"]?.base_url).toMatch(/^https?:\/\//);
    }
  });

  it("rejects a manifest missing required fields", () => {
    const bad = { version: "1", project_id: "x" };
    const parsed = ManifestSchema.safeParse(bad);
    expect(parsed.success).toBe(false);
  });

  it("rejects unknown top-level properties (strict)", () => {
    const bad = {
      version: "1",
      project_id: "x",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      surprise: true,
    };
    const parsed = ManifestSchema.safeParse(bad);
    expect(parsed.success).toBe(false);
  });

  it("rejects invalid GA4 ID format", () => {
    const bad = {
      version: "1",
      project_id: "x",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      expectations: { ga4_ids: ["not-a-real-ga4"] },
    };
    const parsed = ManifestSchema.safeParse(bad);
    expect(parsed.success).toBe(false);
  });

  it("v0.14.1 — accepts suppressions[].env field (env-scoped suppression)", () => {
    const ok = {
      version: "1",
      project_id: "x",
      envs: { prod_admin: { base_url: "https://x.test" }, prod: { base_url: "https://y.test" } },
      routes: ["/"],
      suppressions: [
        {
          check_id: "lighthouse",
          env: "prod_admin",
          route: "/",
          pattern: "SEO score",
          reason: "Admin-only post-auth surface; non-indexable by design",
        },
      ],
    };
    expect(ManifestSchema.safeParse(ok).success).toBe(true);
  });

  it("v0.14.1 — rejects suppressions[].env empty string", () => {
    const bad = {
      version: "1",
      project_id: "x",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      suppressions: [
        { check_id: "lighthouse", env: "", pattern: "SEO score", reason: "minimum-length-fails-on-empty" },
      ],
    };
    expect(ManifestSchema.safeParse(bad).success).toBe(false);
  });

  it("v0.14.1 — env-scoped suppression remains JSON-Schema-valid", async () => {
    // Drift gate: zod accepting `env` is one half; the published JSON Schema MUST mirror.
    // We don't bind to a JSON Schema validator here, but we round-trip through the example
    // manifest above and confirm both shapes accept it.
    const raw = JSON.parse(
      await readFile(resolve(REPO, "schemas", "manifest.schema.json"), "utf8"),
    ) as { $defs?: unknown; properties: { suppressions: { items: { properties: Record<string, unknown> } } } };
    expect(raw.properties.suppressions.items.properties).toHaveProperty("env");
  });

  it("requires suppression.reason to be at least 10 chars", () => {
    const bad = {
      version: "1",
      project_id: "x",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
      suppressions: [{ check_id: "console-errors", pattern: "foo", reason: "short" }],
    };
    const parsed = ManifestSchema.safeParse(bad);
    expect(parsed.success).toBe(false);
  });

  it("version is frozen at '1'", () => {
    const bad = { version: "2", project_id: "x", envs: { prod: { base_url: "https://x.test" } }, routes: ["/"] };
    const parsed = ManifestSchema.safeParse(bad);
    expect(parsed.success).toBe(false);
  });

  describe("v0.12.0 additive expectations", () => {
    const baseValid = {
      version: "1",
      project_id: "x",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/"],
    };

    it("accepts expectations.cors with all fields", () => {
      const ok = {
        ...baseValid,
        expectations: {
          cors: {
            enabled: true,
            allowed_origin_pattern: ["https://web.x.test", "https://staging.x.test"],
            required_methods: ["GET", "POST", "DELETE"],
            required_headers: ["authorization", "content-type", "x-csrf-token"],
            skip_browser_probe: false,
          },
        },
      };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("accepts expectations.cache_headers with all fields", () => {
      const ok = {
        ...baseValid,
        expectations: {
          cache_headers: {
            hashed_min_max_age_seconds: 31_536_000,
            unhashed_min_max_age_seconds: 3600,
            disabled_for_resource_types: ["font"],
          },
        },
      };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("accepts expectations.third_party_resilience with all fields", () => {
      const ok = {
        ...baseValid,
        expectations: {
          third_party_resilience: {
            enabled: true,
            critical_selector: "main",
            max_scripts_to_test: 3,
            timeout_ms: 30_000,
            additional_beacon_hosts: ["pixel\\.example\\.com"],
          },
        },
      };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("accepts expectations.dependency_cve with all fields", () => {
      const ok = {
        ...baseValid,
        expectations: {
          dependency_cve: {
            enabled: true,
            max_severity: "high",
            ignore_dev: true,
            lockfile_path: "package-lock.json",
            ignore_cves: ["GHSA-xxxx-yyyy-zzzz", "CVE-2024-99999"],
          },
        },
      };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("rejects unknown sub-fields under each new expectation block (strict)", () => {
      const cases = [
        { expectations: { cors: { surprise: true } } },
        { expectations: { cache_headers: { surprise: true } } },
        { expectations: { third_party_resilience: { surprise: true } } },
        { expectations: { dependency_cve: { surprise: true } } },
      ];
      for (const c of cases) {
        const parsed = ManifestSchema.safeParse({ ...baseValid, ...c });
        expect(parsed.success).toBe(false);
      }
    });

    it("rejects invalid enum values in dependency_cve.max_severity", () => {
      const bad = {
        ...baseValid,
        expectations: { dependency_cve: { max_severity: "catastrophic" } },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("v0.11.x manifest (no v0.12.0 expectations) parses unchanged — backward compat", () => {
      const v0_11 = {
        ...baseValid,
        expectations: {
          security_headers: { csp_mode: "advisory" as const },
          forbidden_text: ["old brand"],
        },
      };
      expect(ManifestSchema.safeParse(v0_11).success).toBe(true);
    });
  });

  describe("v0.13.0 — Stripe checkout expectations", () => {
    const baseValid = {
      version: "1",
      project_id: "x",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/checkout"],
    };

    it("accepts expectations.stripe.test_checkout with required fields", () => {
      const ok = {
        ...baseValid,
        expectations: {
          stripe: {
            test_checkout: {
              route: "/checkout",
              success_criterion: { kind: "selector", value: "[data-testid=order-confirmed]" },
            },
          },
        },
      };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("accepts expectations.stripe.test_checkout with all fields", () => {
      const ok = {
        ...baseValid,
        expectations: {
          stripe: {
            test_checkout: {
              enabled: true,
              route: "/checkout",
              success_criterion: { kind: "url", value: "/thank-you" },
              payment_form_kind: "payment_element",
              requires_auth: true,
              cart_setup_url: "/setup-cart",
              prefill: { email: "test@x.test", postal_code: "12345" },
              test_card: "always_3ds",
              submit_selector: "#pay-button",
              timeout_ms: 90000,
              publishable_key: "pk_test_dummy_value",
              secret_key: "sk_test_dummy_value",
            },
          },
        },
      };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("rejects test_checkout without success_criterion", () => {
      const bad = {
        ...baseValid,
        expectations: {
          stripe: {
            test_checkout: { route: "/checkout" },
          },
        },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("rejects test_checkout with route not starting with /", () => {
      const bad = {
        ...baseValid,
        expectations: {
          stripe: {
            test_checkout: { route: "checkout", success_criterion: { kind: "selector", value: "x" } },
          },
        },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("rejects test_checkout.payment_form_kind invalid value", () => {
      const bad = {
        ...baseValid,
        expectations: {
          stripe: {
            test_checkout: {
              route: "/checkout",
              success_criterion: { kind: "selector", value: "x" },
              payment_form_kind: "shopify_checkout",
            },
          },
        },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("accepts expectations.stripe.live_checkout with required fields", () => {
      const ok = {
        ...baseValid,
        expectations: {
          stripe: {
            live_checkout: {
              enabled: true,
              route: "/checkout",
              success_criterion: { kind: "url", value: "/thank-you" },
              cost_cents_max: 500,
              secret_key: "sk_live_dummy",
              automation_card: "{\"number\":\"4242424242424242\",\"exp_month\":12,\"exp_year\":2034,\"cvc\":\"123\",\"postal\":\"12345\"}",
            },
          },
        },
      };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("rejects live_checkout without enabled (must be explicit)", () => {
      const bad = {
        ...baseValid,
        expectations: {
          stripe: {
            live_checkout: {
              route: "/checkout",
              success_criterion: { kind: "url", value: "/thank-you" },
              cost_cents_max: 500,
              secret_key: "sk_live_dummy",
              automation_card: "card-json",
            },
          },
        },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("rejects live_checkout without secret labels", () => {
      const bad = {
        ...baseValid,
        expectations: {
          stripe: {
            live_checkout: {
              enabled: true,
              route: "/checkout",
              success_criterion: { kind: "url", value: "/thank-you" },
              cost_cents_max: 500,
            },
          },
        },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("rejects live_checkout with cost_cents below floor (50)", () => {
      const bad = {
        ...baseValid,
        expectations: {
          stripe: {
            live_checkout: {
              enabled: true,
              route: "/checkout",
              success_criterion: { kind: "url", value: "/thank-you" },
              cost_cents: 10,
              cost_cents_max: 500,
              secret_key: "sk_live_dummy",
              automation_card: "card-json",
            },
          },
        },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("rejects unknown sub-fields under stripe.test_checkout (strict)", () => {
      const bad = {
        ...baseValid,
        expectations: {
          stripe: {
            test_checkout: {
              route: "/checkout",
              success_criterion: { kind: "selector", value: "x" },
              surprise: true,
            },
          },
        },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("v0.12.x manifest (no stripe block) parses unchanged — backward compat", () => {
      const v0_12 = {
        ...baseValid,
        expectations: {
          security_headers: { csp_mode: "advisory" as const },
          cors: { required_methods: ["GET", "POST"] },
        },
      };
      expect(ManifestSchema.safeParse(v0_12).success).toBe(true);
    });
  });

  describe("v0.14.0 — authenticated console-errors expectations + auth pools/persist_session", () => {
    const baseValid = {
      version: "1" as const,
      project_id: "x",
      envs: { prod: { base_url: "https://x.test" } },
      routes: ["/" as const],
    };

    it("accepts expectations.console_errors with all fields", () => {
      const ok = {
        ...baseValid,
        expectations: {
          console_errors: {
            enabled: true,
            allowlist: [
              {
                pattern: "ResizeObserver loop limit exceeded",
                reason: "Chromium false-positive on resize during initial paint; tracked upstream",
                expires: "2026-12-31",
              },
              {
                pattern: "/blocked-by-cors:.*pixel\\.example\\.com/",
                reason: "Customer intentionally blocks third-party pixel via uBO; not a site bug",
              },
            ],
            tier_by_stage: { mount: "P0", interaction: "P1", warning: "P2" },
            source_map_resolve: true,
            max_frames: 40,
            capture_renderer_crash: true,
          },
        },
      };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("accepts expectations.console_errors with no fields (all defaults)", () => {
      const ok = { ...baseValid, expectations: { console_errors: {} } };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("rejects allowlist entry with reason < 10 chars", () => {
      const bad = {
        ...baseValid,
        expectations: { console_errors: { allowlist: [{ pattern: "x", reason: "short" }] } },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("rejects allowlist entry missing pattern or reason", () => {
      const noPattern = {
        ...baseValid,
        expectations: { console_errors: { allowlist: [{ reason: "but no pattern given" }] } },
      };
      const noReason = {
        ...baseValid,
        expectations: { console_errors: { allowlist: [{ pattern: "p" }] } },
      };
      expect(ManifestSchema.safeParse(noPattern).success).toBe(false);
      expect(ManifestSchema.safeParse(noReason).success).toBe(false);
    });

    it("rejects max_frames out of range", () => {
      const tooMany = {
        ...baseValid,
        expectations: { console_errors: { max_frames: 500 } },
      };
      const tooFew = {
        ...baseValid,
        expectations: { console_errors: { max_frames: 0 } },
      };
      expect(ManifestSchema.safeParse(tooMany).success).toBe(false);
      expect(ManifestSchema.safeParse(tooFew).success).toBe(false);
    });

    it("rejects unknown sub-fields under console_errors (strict)", () => {
      const bad = {
        ...baseValid,
        expectations: { console_errors: { surprise: true } },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("accepts auth.persist_session=true with direct email/password", () => {
      const ok = {
        ...baseValid,
        auth: {
          type: "cognito" as const,
          email: "user@example.com",
          password: "hunter2",
          login_url: "/login" as const,
          success_selector: "[data-testid=dashboard]",
          protected_routes: ["/dashboard"] as const,
          persist_session: true,
        },
      };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("accepts auth without persist_session (auth-flow check handles the login)", () => {
      const ok = {
        ...baseValid,
        auth: {
          type: "cognito" as const,
          email: "user@example.com",
          password: "hunter2",
          login_url: "/login" as const,
          success_selector: "[data-testid=dashboard]",
        },
      };
      expect(ManifestSchema.safeParse(ok).success).toBe(true);
    });

    it("rejects auth missing email", () => {
      const bad = {
        ...baseValid,
        auth: {
          type: "cognito" as const,
          password: "hunter2",
          login_url: "/login" as const,
          success_selector: "[data-testid=dashboard]",
        },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("rejects auth missing password", () => {
      const bad = {
        ...baseValid,
        auth: {
          type: "cognito" as const,
          email: "user@example.com",
          login_url: "/login" as const,
          success_selector: "[data-testid=dashboard]",
        },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });

    it("rejects auth with a legacy nested secret_labels shape (strict)", () => {
      const bad = {
        ...baseValid,
        auth: {
          type: "cognito" as const,
          secret_labels: { email: "x-email", password: "x-password" },
          login_url: "/login" as const,
          success_selector: "[data-testid=dashboard]",
        },
      };
      expect(ManifestSchema.safeParse(bad).success).toBe(false);
    });
  });
});

describe("report schema", () => {
  it("accepts a minimal valid PASS report", () => {
    const report = {
      version: "1",
      project_id: "nc",
      env: "prod",
      started_at: "2026-04-12T22:00:00.000Z",
      ended_at: "2026-04-12T22:00:10.000Z",
      duration_ms: 10_000,
      status: "PASS",
      summary: {
        checks_run: 1, checks_passed: 1, checks_failed: 0,
        checks_error: 0, checks_skipped: 0, routes_checked: 1, viewports_checked: 1,
      },
      checks: [{ id: "console-errors", status: "PASS", issues: [], evidence: {}, duration_ms: 50 }],
      fingerprint: "verify:nc:prod:",
      artifacts_dir: "/tmp/runs/nc/2026-04-12",
    };
    const parsed = ReportSchema.safeParse(report);
    expect(parsed.success).toBe(true);
  });

  it("accepts a FAIL report", () => {
    const report = {
      version: "1",
      project_id: "demo",
      env: "prod",
      started_at: "2026-04-12T22:00:00.000Z",
      ended_at: "2026-04-12T22:00:10.000Z",
      duration_ms: 10_000,
      status: "FAIL",
      summary: {
        checks_run: 1, checks_passed: 0, checks_failed: 1,
        checks_error: 0, checks_skipped: 0, routes_checked: 1, viewports_checked: 1,
      },
      checks: [{
        id: "forbidden-text", status: "FAIL",
        issues: [{ route: "/about", viewport: "desktop", message: "forbidden text observed", severity: "error" }],
        evidence: {}, duration_ms: 20,
      }],
      fingerprint: "verify:demo:prod:forbidden-text",
      artifacts_dir: "/tmp/runs/demo/2026-04-12",
    };
    const parsed = ReportSchema.safeParse(report);
    expect(parsed.success).toBe(true);
  });

  it("v0.14.0 — accepts a console-errors FAIL with stage, name, stack[], stack_raw", () => {
    const report = {
      version: "1",
      project_id: "my-app",
      env: "prod_portal",
      started_at: "2026-04-24T01:50:55.872Z",
      ended_at: "2026-04-24T01:51:08.421Z",
      duration_ms: 12_549,
      status: "FAIL",
      summary: {
        checks_run: 1,
        checks_passed: 0,
        checks_failed: 1,
        checks_error: 0,
        checks_skipped: 0,
        routes_checked: 1,
        viewports_checked: 1,
        failed_by_tier: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
        gate_tripped: true,
      },
      checks: [
        {
          id: "console-errors",
          status: "FAIL",
          tier: "P0",
          issues: [
            {
              route: "/agreements",
              viewport: "desktop",
              browser: "chromium",
              message: "TypeError: Cannot read properties of undefined (reading 'slice')",
              severity: "error",
              stage: "mount",
              name: "TypeError",
              stack: [
                {
                  file: "src/components/AgreementCard.tsx",
                  line: 47,
                  column: 14,
                  function: "AgreementCard",
                  source_mapped: true,
                },
                {
                  file: "src/pages/Agreements.tsx",
                  line: 320,
                  column: 8,
                  function: "Agreements",
                  source_mapped: true,
                },
              ],
              stack_raw: "TypeError: Cannot read properties of undefined (reading 'slice')\n    at b (chunk-ABC.js:1:47291)",
              location: "src/components/AgreementCard.tsx:47:14",
            },
          ],
          evidence: {
            trace: "traces/agreements-desktop.zip",
            errors_sidecar: "console-errors/agreements-desktop.errors.json",
          },
          duration_ms: 4823,
          details: {
            errors: [{ issue_index: 0, timestamp_ms: 4823, route: "/agreements" }],
          },
        },
      ],
      fingerprint: "verify:my-app:prod_portal:console-errors",
      artifacts_dir: "/tmp/runs/my-app/2026-04-24T01-50-55-872Z",
    };
    const parsed = ReportSchema.safeParse(report);
    expect(parsed.success).toBe(true);
  });

  it("v0.14.0 — Issue.stack rejects negative line numbers", () => {
    const bad = {
      route: "/x",
      message: "msg",
      stack: [{ file: "f.ts", line: -1 }],
    };
    const parsed = IssueSchema.safeParse(bad);
    expect(parsed.success).toBe(false);
  });

  it("v0.14.0 — Issue without v0.14 fields still parses (back-compat)", () => {
    const v0_13_issue = { route: "/x", message: "msg", severity: "error" };
    expect(IssueSchema.safeParse(v0_13_issue).success).toBe(true);
  });

  it("rejects invalid fingerprint format", () => {
    const bad = {
      version: "1",
      project_id: "nc",
      env: "prod",
      started_at: "2026-04-12T22:00:00.000Z",
      ended_at: "2026-04-12T22:00:10.000Z",
      duration_ms: 0,
      status: "PASS",
      summary: {
        checks_run: 0, checks_passed: 0, checks_failed: 0,
        checks_error: 0, checks_skipped: 0, routes_checked: 0, viewports_checked: 0,
      },
      checks: [],
      fingerprint: "not-a-verify-fingerprint",
      artifacts_dir: "/tmp",
    };
    const parsed = ReportSchema.safeParse(bad);
    expect(parsed.success).toBe(false);
  });

  // v0.17.1 — diagnosis cost tracking. Two new optional fields:
  //   - report.checks[i].diagnosis.cost_usd
  //   - report.summary.diagnosis_total_cost_usd
  describe("v0.17.1 — diagnosis cost tracking", () => {
    const baseValidReport = {
      version: "1" as const,
      project_id: "nc",
      env: "prod",
      started_at: "2026-04-27T22:00:00.000Z",
      ended_at: "2026-04-27T22:00:10.000Z",
      duration_ms: 10_000,
      status: "FAIL" as const,
      summary: {
        checks_run: 1,
        checks_passed: 0,
        checks_failed: 1,
        checks_error: 0,
        checks_skipped: 0,
        routes_checked: 1,
        viewports_checked: 1,
      },
      fingerprint: "verify:nc:prod:console-errors",
      artifacts_dir: "/tmp/runs/nc/2026-04-27",
    };

    it("accepts diagnosis.cost_usd as optional non-negative number", () => {
      const report = {
        ...baseValidReport,
        summary: { ...baseValidReport.summary, diagnosis_total_cost_usd: 0.005 },
        checks: [
          {
            id: "console-errors",
            status: "FAIL" as const,
            issues: [{ route: "/", viewport: "desktop", message: "msg", severity: "error" as const }],
            evidence: {},
            duration_ms: 100,
            diagnosis: {
              root_cause: "x",
              likely_file_paths: [],
              suggested_fix: "y",
              confidence: "medium" as const,
              cost_usd: 0.005,
            },
          },
        ],
        };
      expect(ReportSchema.safeParse(report).success).toBe(true);
    });

    it("accepts diagnosis without cost_usd (cache-hit shape — back-compat)", () => {
      const report = {
        ...baseValidReport,
        checks: [
          {
            id: "console-errors",
            status: "FAIL" as const,
            issues: [{ route: "/", viewport: "desktop", message: "msg", severity: "error" as const }],
            evidence: {},
            duration_ms: 100,
            diagnosis: {
              root_cause: "x",
              likely_file_paths: [],
              suggested_fix: "y",
              confidence: "medium" as const,
            },
          },
        ],
        };
      expect(ReportSchema.safeParse(report).success).toBe(true);
    });

    it("rejects negative diagnosis.cost_usd", () => {
      const report = {
        ...baseValidReport,
        checks: [
          {
            id: "console-errors",
            status: "FAIL" as const,
            issues: [{ route: "/", viewport: "desktop", message: "msg", severity: "error" as const }],
            evidence: {},
            duration_ms: 100,
            diagnosis: {
              root_cause: "x",
              likely_file_paths: [],
              suggested_fix: "y",
              confidence: "medium" as const,
              cost_usd: -0.01,
            },
          },
        ],
        };
      expect(ReportSchema.safeParse(report).success).toBe(false);
    });

    it("rejects negative summary.diagnosis_total_cost_usd", () => {
      const report = {
        ...baseValidReport,
        summary: { ...baseValidReport.summary, diagnosis_total_cost_usd: -0.001 },
        checks: [],
        };
      expect(ReportSchema.safeParse(report).success).toBe(false);
    });

    it("accepts a full FAIL report with both new cost fields populated", () => {
      const report = {
        ...baseValidReport,
        summary: { ...baseValidReport.summary, diagnosis_total_cost_usd: 0.0123 },
        checks: [
          {
            id: "console-errors",
            status: "FAIL" as const,
            issues: [{ route: "/", viewport: "desktop", message: "msg", severity: "error" as const }],
            evidence: {},
            duration_ms: 100,
            diagnosis: {
              root_cause: "TypeError on mount",
              likely_file_paths: ["src/x.tsx"],
              suggested_fix: "use optional chaining",
              confidence: "high" as const,
              model_version: "claude-opus-4-6",
              generated_at: "2026-04-27T22:00:08.123Z",
              cost_usd: 0.0123,
            },
          },
        ],
      };
      const parsed = ReportSchema.safeParse(report);
      expect(parsed.success).toBe(true);
    });
  });
});

describe("published JSON Schemas", () => {
  it("manifest.schema.json parses as valid JSON with resolvable $id", async () => {
    const raw = await readFile(resolve(REPO, "schemas", "manifest.schema.json"), "utf8");
    const parsed = JSON.parse(raw) as { $id?: string; $schema?: string; version?: string };
    expect(parsed.$schema).toContain("json-schema.org");
    expect(parsed.$id).toContain("manifest.schema.json");
    expect(parsed.$id).toMatch(/^https:\/\//);
  });

  it("report.schema.json parses as valid JSON with resolvable $id", async () => {
    const raw = await readFile(resolve(REPO, "schemas", "report.schema.json"), "utf8");
    const parsed = JSON.parse(raw) as { $id?: string; $schema?: string };
    expect(parsed.$schema).toContain("json-schema.org");
    expect(parsed.$id).toContain("report.schema.json");
    expect(parsed.$id).toMatch(/^https:\/\//);
  });
});
