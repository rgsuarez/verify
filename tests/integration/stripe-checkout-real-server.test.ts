import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  CLEAN_HTML,
  CLEAN_SECURITY_HEADERS,
  startFixtureServer,
  type FixtureServer,
} from "./helpers/fixture-server.js";
import { spawnCli } from "./helpers/spawn-cli.js";

/**
 * Integration tests for the Stripe checkout checks at the CLI boundary.
 *
 * These tests exercise the CLI flag plumbing + the SKIP/WARNING decision
 * tree. The full Element-driving flow (which needs a real Stripe.js +
 * mounted iframe) is unit-tested with mocked Playwright. The integration
 * focus is on the protocol layer:
 *
 *   - Stripe.js NOT loaded → stripe-checkout-test SKIPs silently
 *   - Stripe.js loaded but no manifest config → SKIP with WARNING
 *   - stripe-checkout-live without --allow-live-payments → SKIP with WARNING
 *   - stripe-checkout-live with cost_cents > cost_cents_max → ERROR
 *
 * The page fixtures are simple HTML pages that either include or omit a
 * <script src="https://js.stripe.com/v3/"> tag. The actual Stripe.js
 * script is loaded from real Stripe (cached by Chromium); the loaded
 * script doesn't matter — only the network request to js.stripe.com is
 * what the detection check looks at.
 */

const HTML_WITH_STRIPE_JS = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Fake Checkout (Stripe.js loaded)</title>
  <meta name="description" content="Integration fixture — page that loads Stripe.js but doesn't mount Element." />
  <link rel="canonical" href="http://127.0.0.1/" />
  <meta property="og:title" content="Fake Checkout" />
  <meta property="og:description" content="Test page." />
  <meta property="og:image" content="http://127.0.0.1/og.png" />
  <script type="application/ld+json">
    { "@context": "https://schema.org", "@type": "Organization", "name": "Verify Stripe Fixture", "url": "http://127.0.0.1/" }
  </script>
  <!-- The detection check looks for any request to js.stripe.com/v3 -->
  <script src="https://js.stripe.com/v3/" async></script>
</head>
<body>
  <main>
    <h1>Fake Checkout</h1>
    <p>Loads Stripe.js but doesn't mount an Element. stripe-checkout-test should detect Stripe.js and emit a missing-config warning.</p>
  </main>
</body>
</html>`;

describe("stripe-checkout — CLI integration (protocol layer)", () => {
  let cleanServer: FixtureServer | undefined;
  let stripeJsServer: FixtureServer | undefined;

  beforeAll(async () => {
    // Page A: clean HTML, no Stripe.js → check should SKIP silently
    cleanServer = await startFixtureServer({ html: CLEAN_HTML, headers: CLEAN_SECURITY_HEADERS });
    // Page B: HTML that loads Stripe.js but no Element mount → SKIP with WARNING
    stripeJsServer = await startFixtureServer({ html: HTML_WITH_STRIPE_JS, headers: CLEAN_SECURITY_HEADERS });
  }, 30_000);

  afterAll(async () => {
    await cleanServer?.close();
    await stripeJsServer?.close();
  });

  let fixtureDir: string;

  beforeEach(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), "verify-stripe-integration-"));
  });

  async function writeManifest(args: { baseUrl: string; extra?: Record<string, unknown> }): Promise<void> {
    const manifest: Record<string, unknown> = {
      version: "1",
      project_id: "stripe-fixture",
      envs: { test: { base_url: args.baseUrl } },
      routes: ["/"],
      viewports: ["desktop"],
      ...args.extra,
    };
    await writeFile(join(fixtureDir, ".verify.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }

  it("SKIP silently when Stripe.js NOT loaded on the page (stripe-checkout-test)", async () => {
    await writeManifest({ baseUrl: cleanServer!.url });
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test", "--checks", "stripe-checkout-test"],
    });
    expect(out.exitCode).toBe(0);
    expect(out.report?.status).toBe("PASS");
    const check = out.report?.checks.find((c) => c.id === "stripe-checkout-test");
    expect(check?.status).toBe("SKIP");
    expect(check?.issues ?? []).toHaveLength(0);
  }, 60_000);

  it("SKIP with WARNING when Stripe.js detected but no manifest config (stripe-checkout-test)", async () => {
    await writeManifest({ baseUrl: stripeJsServer!.url });
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test", "--checks", "stripe-checkout-test"],
    });
    expect(out.exitCode).toBe(0);
    expect(out.report?.status).toBe("PASS");
    const check = out.report?.checks.find((c) => c.id === "stripe-checkout-test");
    expect(check?.status).toBe("SKIP");
    expect(check?.issues[0]?.severity).toBe("warning");
    expect(check?.issues[0]?.message).toContain("Stripe.js detected");
  }, 60_000);

  it("SKIP with WARNING for stripe-checkout-live without --allow-live-payments", async () => {
    await writeManifest({
      baseUrl: cleanServer!.url,
      extra: {
        expectations: {
          stripe: {
            live_checkout: {
              enabled: true,
              route: "/",
              success_criterion: { kind: "url", value: "/thank-you" },
              cost_cents_max: 500,
              secret_key: "sk_live_dummy",
              automation_card: "{\"number\":\"4242424242424242\",\"exp_month\":12,\"exp_year\":2034,\"cvc\":\"123\",\"postal\":\"12345\"}",
            },
          },
        },
      },
    });
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test", "--checks", "stripe-checkout-live"],
    });
    expect(out.exitCode).toBe(0);
    const check = out.report?.checks.find((c) => c.id === "stripe-checkout-live");
    expect(check?.status).toBe("SKIP");
    expect(check?.issues[0]?.severity).toBe("warning");
    expect(check?.issues[0]?.message).toContain("--allow-live-payments");
  }, 60_000);

  it("ERROR when stripe-checkout-live cost_cents > cost_cents_max (with --allow-live-payments set)", async () => {
    await writeManifest({
      baseUrl: cleanServer!.url,
      extra: {
        expectations: {
          stripe: {
            live_checkout: {
              enabled: true,
              route: "/",
              success_criterion: { kind: "url", value: "/thank-you" },
              cost_cents: 1000,
              cost_cents_max: 500,
              secret_key: "sk_live_dummy",
              automation_card: "{\"number\":\"4242424242424242\",\"exp_month\":12,\"exp_year\":2034,\"cvc\":\"123\",\"postal\":\"12345\"}",
            },
          },
        },
      },
    });
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test", "--checks", "stripe-checkout-live", "--allow-live-payments"],
    });
    // ERROR-status check trips exit code 2
    expect(out.exitCode).toBe(2);
    const check = out.report?.checks.find((c) => c.id === "stripe-checkout-live");
    expect(check?.status).toBe("ERROR");
    expect(check?.issues[0]?.message).toContain("> cost_cents_max");
  }, 60_000);

  it("SKIP silently for stripe-checkout-live when expectations.stripe.live_checkout is absent", async () => {
    await writeManifest({ baseUrl: cleanServer!.url });
    const out = await spawnCli({
      cwd: fixtureDir,
      args: ["run", "--env", "test", "--checks", "stripe-checkout-live", "--allow-live-payments"],
    });
    expect(out.exitCode).toBe(0);
    const check = out.report?.checks.find((c) => c.id === "stripe-checkout-live");
    expect(check?.status).toBe("SKIP");
    expect(check?.issues ?? []).toHaveLength(0);
  }, 60_000);
});
