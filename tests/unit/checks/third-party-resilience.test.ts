import type { Browser, BrowserContext, ConsoleMessage, Page, Request, Response } from "playwright";
import { describe, expect, it } from "vitest";

import { identifyCrossOriginScripts, thirdPartyResilience } from "../../../src/checks/third-party-resilience.js";
import type { CheckContext, NetworkEvent } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

interface ScriptInput {
  url: string;
  failed?: boolean;
}

function mkScriptEvent(s: ScriptInput): NetworkEvent {
  return {
    request: { url: () => s.url, resourceType: () => "script" } as unknown as Request,
    response: s.failed === true ? null : ({ status: () => 200 } as unknown as Response),
    failed: s.failed === true,
  };
}

function mkDocEvent(url: string): NetworkEvent {
  return {
    request: { url: () => url, resourceType: () => "document" } as unknown as Request,
    response: { status: () => 200 } as unknown as Response,
    failed: false,
  };
}

interface MockPageOpts {
  pageUrl: string;
  /** Selector → present? Used by selectorPresent() via page.$ */
  selectors?: Record<string, boolean>;
  /** Optional override: control what newPage() opened by testScript() does. */
  blockedSelectors?: Record<string, boolean>;
  /** Console error count emitted by mock blocked-page navigation. */
  blockedErrorCount?: number;
}

function makeBaselineCtx(opts: MockPageOpts, scripts: ScriptInput[]): CheckContext {
  const consoleMessages: ConsoleMessage[] = [];
  const events: NetworkEvent[] = [mkDocEvent(opts.pageUrl), ...scripts.map(mkScriptEvent)];

  // Construct a fake Page with .url(), .$, and .context() that returns a fake
  // BrowserContext whose .browser() returns a fake Browser whose .newContext()
  // returns a fake BrowserContext whose .newPage() returns a configurable Page
  // for the resilience-test inner loop.
  const baselineSelectors = opts.selectors ?? { h1: true };
  const blockedSelectors = opts.blockedSelectors ?? baselineSelectors;
  const blockedErrors = opts.blockedErrorCount ?? 0;

  const innerListeners: Array<(msg: ConsoleMessage) => void> = [];
  const innerPageErrorListeners: Array<(err: Error) => void> = [];

  /* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
  const innerPage: Partial<Page> = {
    on: ((event: string, listener: any) => {
      if (event === "console") innerListeners.push(listener);
      if (event === "pageerror") innerPageErrorListeners.push(listener);
      return innerPage as Page;
    }) as any,
    route: (async (_url: string, _handler: any) => undefined) as any,
    goto: (async () => {
      // Simulate JS errors firing during navigation (after the on('console')
      // listeners have been attached).
      for (let i = 0; i < blockedErrors; i += 1) {
        for (const l of innerListeners) {
          l({
            type: () => "error",
            text: () => `Uncaught TypeError: dependency missing #${i}`,
          } as unknown as ConsoleMessage);
        }
      }
      return null;
    }) as Page["goto"],
    $: (async (sel: string) => (blockedSelectors[sel] === true ? ({} as any) : null)) as any,
    close: (async () => undefined) as Page["close"],
  };
  /* eslint-enable */

  const innerContext: Partial<BrowserContext> = {
    newPage: (async () => innerPage as Page) as BrowserContext["newPage"],
    close: (async () => undefined) as BrowserContext["close"],
  };

  const fakeBrowser: Partial<Browser> = {
    newContext: (async () => innerContext as BrowserContext) as Browser["newContext"],
  };

  const baselineContext: Partial<BrowserContext> = {
    browser: () => fakeBrowser as Browser,
  };

  /* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
  const baselinePage: Partial<Page> = {
    url: () => opts.pageUrl,
    context: () => baselineContext as BrowserContext,
    $: (async (sel: string) => (baselineSelectors[sel] === true ? ({} as any) : null)) as any,
  };
  /* eslint-enable */

  return {
    page: baselinePage as Page,
    consoleMessages,
    consoleEvents: [],
    networkEvents: events,
    logger: silentLogger,
    evidenceDir: "/tmp",
    firstInteractionAt: null,
    markInteraction: () => {},
    now: () => new Date("2026-04-18T10:00:00Z"),
  };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "test",
  envs: { prod: { base_url: "https://x.test" } },
  routes: ["/"],
  viewports: ["desktop"],
};

const enabledManifest: Manifest = {
  ...baseManifest,
  expectations: { third_party_resilience: { enabled: true } },
};

describe("identifyCrossOriginScripts", () => {
  it("returns cross-origin scripts excluding beacon hosts", () => {
    const base = new URL("https://x.test/");
    const events: NetworkEvent[] = [
      mkScriptEvent({ url: "https://x.test/local.js" }),
      mkScriptEvent({ url: "https://cdn.other.com/lib.js" }),
      mkScriptEvent({ url: "https://www.google-analytics.com/analytics.js" }),
      mkScriptEvent({ url: "https://www.googletagmanager.com/gtag/js" }),
      mkScriptEvent({ url: "https://cdn.stripe.com/v3/" }),
    ];
    const out = identifyCrossOriginScripts(events, base, []);
    expect(out).toEqual(["https://cdn.other.com/lib.js", "https://cdn.stripe.com/v3/"]);
  });

  it("respects additional_beacon_hosts regex patterns", () => {
    const base = new URL("https://x.test/");
    const events: NetworkEvent[] = [
      mkScriptEvent({ url: "https://pixel.example.com/p.js" }),
      mkScriptEvent({ url: "https://cdn.example.com/lib.js" }),
    ];
    const out = identifyCrossOriginScripts(events, base, [/^pixel\./]);
    expect(out).toEqual(["https://cdn.example.com/lib.js"]);
  });

  it("de-duplicates by URL", () => {
    const base = new URL("https://x.test/");
    const events: NetworkEvent[] = [
      mkScriptEvent({ url: "https://cdn.other.com/lib.js" }),
      mkScriptEvent({ url: "https://cdn.other.com/lib.js" }),
    ];
    expect(identifyCrossOriginScripts(events, base, [])).toEqual(["https://cdn.other.com/lib.js"]);
  });

  it("ignores failed requests + non-script resources", () => {
    const base = new URL("https://x.test/");
    const events: NetworkEvent[] = [
      mkScriptEvent({ url: "https://cdn.other.com/failed.js", failed: true }),
      {
        request: { url: () => "https://cdn.other.com/style.css", resourceType: () => "stylesheet" } as unknown as Request,
        response: { status: () => 200 } as unknown as Response,
        failed: false,
      },
    ];
    expect(identifyCrossOriginScripts(events, base, [])).toEqual([]);
  });
});

describe("check: third-party-resilience", () => {
  it("SKIP when enabled is not true (default)", async () => {
    const ctx = makeBaselineCtx({ pageUrl: "https://x.test/" }, []);
    const result = await thirdPartyResilience.run(ctx, baseManifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("SKIP when baseline page does not render critical_selector", async () => {
    const ctx = makeBaselineCtx({ pageUrl: "https://x.test/", selectors: { h1: false } }, []);
    const result = await thirdPartyResilience.run(ctx, enabledManifest, "/", "desktop");
    expect(result.status).toBe("SKIP");
    expect(result.issues[0]?.message).toContain("did not render in baseline");
  });

  it("PASS when no cross-origin scripts found", async () => {
    const ctx = makeBaselineCtx({ pageUrl: "https://x.test/" }, [
      { url: "https://x.test/local.js" },
      { url: "https://www.google-analytics.com/analytics.js" }, // beacon — excluded
    ]);
    const result = await thirdPartyResilience.run(ctx, enabledManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.details?.["scripts_tested"]).toBe(0);
  });

  it("PASS when blocking each cross-origin script still renders critical_selector", async () => {
    const ctx = makeBaselineCtx(
      { pageUrl: "https://x.test/", selectors: { h1: true }, blockedSelectors: { h1: true } },
      [{ url: "https://cdn.other.com/widget.js" }],
    );
    const result = await thirdPartyResilience.run(ctx, enabledManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.details?.["scripts_tested"]).toBe(1);
  });

  it("FAIL when blocking a script causes critical_selector to disappear", async () => {
    const ctx = makeBaselineCtx(
      { pageUrl: "https://x.test/", selectors: { h1: true }, blockedSelectors: { h1: false } },
      [{ url: "https://cdn.other.com/required-widget.js" }],
    );
    const result = await thirdPartyResilience.run(ctx, enabledManifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.severity).toBe("error");
    expect(result.issues[0]?.message).toContain("hard runtime dependency");
  });

  it("WARN when blocking a script renders but produces JS errors", async () => {
    const ctx = makeBaselineCtx(
      { pageUrl: "https://x.test/", selectors: { h1: true }, blockedSelectors: { h1: true }, blockedErrorCount: 2 },
      [{ url: "https://cdn.other.com/widget.js" }],
    );
    const result = await thirdPartyResilience.run(ctx, enabledManifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues[0]?.severity).toBe("warning");
    expect(result.issues[0]?.message).toContain("degrades");
  });

  it("respects max_scripts_to_test cap", async () => {
    const ctx = makeBaselineCtx({ pageUrl: "https://x.test/" }, [
      { url: "https://cdn1.other.com/a.js" },
      { url: "https://cdn2.other.com/b.js" },
      { url: "https://cdn3.other.com/c.js" },
      { url: "https://cdn4.other.com/d.js" },
    ]);
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { third_party_resilience: { enabled: true, max_scripts_to_test: 2 } },
    };
    const result = await thirdPartyResilience.run(ctx, manifest, "/", "desktop");
    expect(result.details?.["scripts_total"]).toBe(2);
    expect(result.details?.["scripts_tested"]).toBe(2);
  });

  it("respects custom critical_selector", async () => {
    const ctx = makeBaselineCtx(
      {
        pageUrl: "https://x.test/",
        selectors: { "[data-app-mounted]": true },
        blockedSelectors: { "[data-app-mounted]": false },
      },
      [{ url: "https://cdn.other.com/app.js" }],
    );
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { third_party_resilience: { enabled: true, critical_selector: "[data-app-mounted]" } },
    };
    const result = await thirdPartyResilience.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect(result.issues[0]?.message).toContain("[data-app-mounted]");
  });

  it("honors suppressions", async () => {
    const ctx = makeBaselineCtx(
      { pageUrl: "https://x.test/", selectors: { h1: true }, blockedSelectors: { h1: false } },
      [{ url: "https://cdn.other.com/required-widget.js" }],
    );
    const manifest: Manifest = {
      ...baseManifest,
      expectations: { third_party_resilience: { enabled: true } },
      suppressions: [
        {
          check_id: "third-party-resilience",
          pattern: "required-widget.js",
          reason: "Widget vendor SLA covers this — 99.99% uptime contract (LEGAL-12)",
        },
      ],
    };
    const result = await thirdPartyResilience.run(ctx, manifest, "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.suppressed_issue_count).toBe(1);
  });

  it("ERRORs when BrowserContext has no parent Browser", async () => {
    const ctx = makeBaselineCtx({ pageUrl: "https://x.test/" }, [{ url: "https://cdn.other.com/x.js" }]);
    // Override page.context().browser() to return null
    (ctx.page as unknown as { context: () => { browser: () => null } }).context = () => ({ browser: () => null });
    const result = await thirdPartyResilience.run(ctx, enabledManifest, "/", "desktop");
    expect(result.status).toBe("ERROR");
  });
});
