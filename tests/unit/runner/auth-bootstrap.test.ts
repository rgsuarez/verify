import type { BrowserContext, Page } from "playwright";
import { describe, expect, it, vi } from "vitest";

import { bootstrapAuthState, type BootstrapOpts } from "../../../src/runner/auth-bootstrap.js";
import type { AuthConfig, Manifest } from "../../../src/schemas.js";

// A minimal duck-typed Page that exercises every Playwright surface
// `bootstrapAuthState` touches. `behavior` lets each test override which
// selectors succeed/fail and what waitFor returns.
function fakePage(behavior: {
  fillSucceedsFor?: RegExp;
  clickSucceedsFor?: RegExp;
  waitForSucceeds?: boolean;
  postLoginUrl?: string;
} = {}): { page: Page; context: BrowserContext; storageStateSpy: ReturnType<typeof vi.fn> } {
  const fillFor = behavior.fillSucceedsFor ?? /.*/;
  const clickFor = behavior.clickSucceedsFor ?? /.*/;
  const waitOk = behavior.waitForSucceeds ?? true;
  const postUrl = behavior.postLoginUrl ?? "https://x.test/dashboard";

  const storageStateSpy = vi.fn(async () => ({ cookies: [{ name: "session", value: "abc" }], origins: [] }));
  const fakeCtx = {
    close: async () => {},
    storageState: storageStateSpy,
  } as unknown as BrowserContext;

  const fakePg = {
    context: () => fakeCtx,
    goto: async () => null,
    url: () => postUrl,
    title: async () => "Dashboard",
    locator: (sel: string) => {
      const ops = {
        fill: async () => {
          if (!fillFor.test(sel)) throw new Error(`fake: fill not configured for ${sel}`);
        },
        click: async () => {
          if (!clickFor.test(sel)) throw new Error(`fake: click not configured for ${sel}`);
        },
        waitFor: async () => {
          if (!waitOk) throw new Error("waitFor timeout");
        },
      };
      return { ...ops, first: () => ops };
    },
    waitForURL: async () => {},
  } as unknown as Page;

  return { page: fakePg, context: fakeCtx, storageStateSpy };
}

const baseManifest: Manifest = {
  version: "1",
  project_id: "x",
  envs: { prod: { base_url: "https://x.test" } },
  routes: ["/dashboard"],
  viewports: ["desktop"],
};

const baseAuth: AuthConfig = {
  type: "cognito",
  email: "user@example.com",
  password: "p@ssw0rd",
  login_url: "/login",
  success_selector: "[data-testid=dashboard]",
  persist_session: true,
};

function baseOpts(over: Partial<BootstrapOpts> = {}): BootstrapOpts {
  return {
    manifest: baseManifest,
    auth: baseAuth,
    baseOrigin: "https://x.test",
    browser: {} as BootstrapOpts["browser"], // ignored when pageOverride is set
    ...over,
  };
}

describe("bootstrapAuthState", () => {
  it("happy path → returns ok with captured storageState (credentials read from manifest)", async () => {
    const { page, storageStateSpy } = fakePage();
    const result = await bootstrapAuthState(baseOpts({ pageOverride: page }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.cookies?.[0]).toMatchObject({ name: "session", value: "abc" });
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(storageStateSpy).toHaveBeenCalledTimes(1);
  });

  it("credentialsOverride beats the manifest credentials when supplied", async () => {
    const { page } = fakePage();
    const result = await bootstrapAuthState(
      baseOpts({
        pageOverride: page,
        credentialsOverride: { email: "override@x.test", password: "override-pw" },
      }),
    );
    expect(result.ok).toBe(true);
  });

  it("returns ok=false when login form's email selector chain fails", async () => {
    // No fill selector matches → fillLogin throws "no email/username input matched"
    const { page } = fakePage({ fillSucceedsFor: /__never__/ });
    const result = await bootstrapAuthState(baseOpts({ pageOverride: page }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("auth bootstrap failed");
      expect(result.error).toContain("email/username input matched");
    }
  });

  it("returns ok=false when success_selector waitFor times out", async () => {
    const { page } = fakePage({ waitForSucceeds: false });
    const result = await bootstrapAuthState(baseOpts({ pageOverride: page }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("waitFor timeout");
      expect(result.error).toContain("post-login url=");
    }
  });

  it("returns ok=false when auth.email is empty (placeholder missed)", async () => {
    const { page } = fakePage();
    const result = await bootstrapAuthState(
      baseOpts({
        pageOverride: page,
        auth: { ...baseAuth, email: "" } as AuthConfig,
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("credential fetch failed");
      expect(result.error).toContain("auth.email");
    }
  });
});
