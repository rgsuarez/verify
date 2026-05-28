import type { Browser, BrowserContext, BrowserType, ConsoleMessage, Page, Request, Response } from "playwright";
import { chromium, firefox, webkit } from "playwright";

import type { EnvConfig, Viewport } from "../schemas.js";
import { VIEWPORT_SIZES } from "../schemas.js";
import type { Logger } from "../util/logger.js";
import type { ConsoleEvent, NetworkEvent } from "../checks/types.js";
import type { RetryBudget } from "../util/retry.js";
import { withInfraRetry } from "../util/retry.js";
import type { StorageState } from "./auth-bootstrap.js";

export type BrowserEngine = "chromium" | "firefox" | "webkit";

export interface RouteCapture {
  page: Page;
  consoleMessages: ConsoleMessage[];
  /** v0.14.0 — structured event stream; superset of consoleMessages. */
  consoleEvents: ConsoleEvent[];
  networkEvents: NetworkEvent[];
  /** Absolute path to the Playwright trace .zip for this route, if tracing was enabled. */
  tracePath?: string;
}

const ENGINES: Record<BrowserEngine, BrowserType> = { chromium, firefox, webkit };

function safeTraceFname(route: string, viewport: Viewport, browser: BrowserEngine): string {
  const slug = (route === "/" ? "root" : route.replace(/^\//, "")).replace(/[^\w-]/g, "_");
  // Only include the browser prefix when it's NOT chromium — keeps existing
  // single-browser runs' trace filenames stable (chromium was the sole
  // engine through v0.7). Multi-browser runs tag firefox/webkit explicitly.
  return browser === "chromium" ? `${slug}-${viewport}` : `${slug}-${viewport}-${browser}`;
}

export class BrowserPool {
  private browsers = new Map<BrowserEngine, Browser>();
  private contexts = new Map<BrowserEngine, Map<Viewport, BrowserContext>>();
  /**
   * v0.14.0 — when set (by orchestrator after auth bootstrap), every newly
   * created BrowserContext is seeded with this StorageState. Existing pooled
   * contexts are NOT retroactively re-seeded; the orchestrator must call this
   * BEFORE the per-route loop starts (which it does — bootstrap runs first).
   * Null disables seeding; this is the default for runs without auth.
   */
  private storageState: StorageState | null = null;

  constructor(private readonly logger: Logger) {}

  async launch(engines: readonly BrowserEngine[] = ["chromium"]): Promise<void> {
    for (const engine of engines) {
      if (this.browsers.has(engine)) continue;
      this.logger.debug("browser.launching", { engine });
      const browser = await ENGINES[engine].launch({ headless: true });
      this.browsers.set(engine, browser);
      this.contexts.set(engine, new Map());
    }
  }

  /**
   * Set (or clear) the StorageState seeded into every NEW BrowserContext
   * created by getContext(). Call BEFORE getContext() for a given (engine,
   * viewport) — pooled contexts created earlier are not re-seeded.
   */
  setStorageState(state: StorageState | null): void {
    this.storageState = state;
  }

  /** Diagnostic: get a Browser for the bootstrap path (which spins its own context). */
  getBrowser(engine: BrowserEngine): Browser | undefined {
    return this.browsers.get(engine);
  }

  async getContext(engine: BrowserEngine, viewport: Viewport, env: EnvConfig): Promise<BrowserContext> {
    const browser = this.browsers.get(engine);
    if (browser === undefined) throw new Error(`BrowserPool.launch(${engine}) not called`);
    const perViewport = this.contexts.get(engine)!;
    const existing = perViewport.get(viewport);
    if (existing !== undefined) return existing;

    const size = VIEWPORT_SIZES[viewport];
    const ctx = await browser.newContext({
      viewport: { width: size.width, height: size.height },
      userAgent: size.userAgent,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: env.extra_headers ?? {},
      deviceScaleFactor: viewport === "mobile" ? 3 : 1,
      isMobile: viewport === "mobile",
      hasTouch: viewport === "mobile",
      ...(this.storageState !== null ? { storageState: this.storageState } : {}),
    });
    perViewport.set(viewport, ctx);
    return ctx;
  }

  async captureRoute(
    engine: BrowserEngine,
    viewport: Viewport,
    env: EnvConfig,
    url: string,
    navTimeoutMs: number,
    retryBudget?: RetryBudget,
    traceOpts?: { outDir: string; route: string },
  ): Promise<RouteCapture> {
    const ctx = await this.getContext(engine, viewport, env);
    const page = await ctx.newPage();
    const consoleMessages: ConsoleMessage[] = [];
    const consoleEvents: ConsoleEvent[] = [];
    const networkEvents: NetworkEvent[] = [];
    // Capture-relative wall-clock origin. console-errors uses the delta as
    // the basis for stage classification (mount vs interaction).
    const captureStartedAt = performance.now();
    const sinceStart = (): number => Math.round(performance.now() - captureStartedAt);

    let tracePath: string | undefined;
    if (traceOpts !== undefined) {
      try {
        await ctx.tracing.start({ screenshots: true, snapshots: true, sources: false });
        tracePath = `${traceOpts.outDir}/${safeTraceFname(traceOpts.route, viewport, engine)}.zip`;
      } catch {
        // Tracing isn't load-bearing — if it fails to start, continue without it.
      }
    }

    page.on("console", (msg) => {
      consoleMessages.push(msg);
      const loc = msg.location();
      consoleEvents.push({
        kind: "console",
        type: msg.type(),
        text: msg.text(),
        location: { url: loc.url, lineNumber: loc.lineNumber, columnNumber: loc.columnNumber },
        timestamp_ms: sinceStart(),
      });
    });
    page.on("pageerror", (err) => {
      // Preserve back-compat ConsoleMessage shape for legacy consumers.
      consoleMessages.push({
        type: () => "error",
        text: () => `pageerror: ${err.message}`,
        location: () => ({ url: "", lineNumber: 0, columnNumber: 0 }),
      } as unknown as ConsoleMessage);
      // v0.14.0 — structured event with full error metadata. console-errors v2
      // pulls name + stack from here to produce source-mapped diagnoses.
      const ev: ConsoleEvent = {
        kind: "pageerror",
        type: "error",
        text: err.message,
        timestamp_ms: sinceStart(),
      };
      if (err.name !== "" && err.name !== "Error") ev.name = err.name;
      if (err.stack !== undefined && err.stack !== "") ev.stack = err.stack;
      consoleEvents.push(ev);
    });
    page.on("crash", () => {
      // Renderer process death (OOM, segfault, GPU driver crash). Rare but
      // catastrophic — surface as a synthetic RendererCrash event with no
      // stack (the renderer is gone; nothing to introspect).
      const text = "renderer process crashed";
      consoleMessages.push({
        type: () => "error",
        text: () => `crash: ${text}`,
        location: () => ({ url: "", lineNumber: 0, columnNumber: 0 }),
      } as unknown as ConsoleMessage);
      consoleEvents.push({
        kind: "crash",
        type: "error",
        text,
        name: "RendererCrash",
        timestamp_ms: sinceStart(),
      });
    });

    const requestMap = new Map<Request, { response: Response | null; failed: boolean }>();
    page.on("request", (req) => requestMap.set(req, { response: null, failed: false }));
    page.on("response", (res) => {
      const rec = requestMap.get(res.request());
      if (rec !== undefined) rec.response = res;
    });
    page.on("requestfailed", (req) => {
      const rec = requestMap.get(req);
      if (rec !== undefined) rec.failed = true;
    });

    try {
      await withInfraRetry(() => page.goto(url, { timeout: navTimeoutMs, waitUntil: "networkidle" }), {
        attempts: 3,
        ...(retryBudget !== undefined ? { budget: retryBudget } : {}),
        label: `nav:${url}`,
      });
    } catch (e: unknown) {
      this.logger.warn("navigation.failed", {
        url,
        engine,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    for (const [req, meta] of requestMap.entries()) {
      networkEvents.push({ request: req, response: meta.response, failed: meta.failed });
    }

    if (tracePath !== undefined) {
      try {
        await ctx.tracing.stop({ path: tracePath });
      } catch {
        tracePath = undefined;
      }
    }

    return {
      page,
      consoleMessages,
      consoleEvents,
      networkEvents,
      ...(tracePath !== undefined ? { tracePath } : {}),
    };
  }

  async close(): Promise<void> {
    for (const perViewport of this.contexts.values()) {
      for (const ctx of perViewport.values()) {
        await ctx.close().catch(() => {});
      }
    }
    this.contexts.clear();
    for (const browser of this.browsers.values()) {
      await browser.close().catch(() => {});
    }
    this.browsers.clear();
  }
}
