import type { BrowserContext, Page, Request as PwRequest, Response as PwResponse } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __clearTestHooks,
  __setTestHooks,
  signingCeremonyHappyPath,
} from "../../../src/checks/signing-ceremony-happy-path.js";
import type { CheckContext } from "../../../src/checks/types.js";
import type { Manifest } from "../../../src/schemas.js";
import type { CreatedCeremony, EsignProducerClient } from "../../../src/util/esign-producer-client.js";
import { EsignApiError } from "../../../src/util/esign-producer-client.js";
import { createLogger } from "../../../src/util/logger.js";

const silentLogger = createLogger({ stream: "none" });

function makeManifest(opts: { enabled?: boolean }): Manifest {
  const expectations: Record<string, unknown> = {};
  if (opts.enabled !== undefined) {
    expectations["signing_ceremony_happy_path"] = {
      enabled: opts.enabled,
      api_base_url: "http://127.0.0.1:9999",
      document_s3_uri: "s3://verify-fixtures/ceremony-probe.pdf",
    };
  }
  return {
    version: "1",
    project_id: "esign-test",
    envs: { dev: { base_url: "https://app.example.com" } },
    routes: ["/"],
    viewports: ["desktop"],
    ...(Object.keys(expectations).length > 0 ? { expectations } : {}),
  } as unknown as Manifest;
}

function makeCtx(): CheckContext {
  return {
    page: {} as CheckContext["page"],
    consoleMessages: [],
    consoleEvents: [],
    networkEvents: [],
    logger: silentLogger,
    evidenceDir: "/tmp/verify-test",
    firstInteractionAt: null,
    markInteraction: () => {},
    now: () => new Date("2026-04-24T00:00:00Z"),
  };
}

interface FakePageOpts {
  /** Map of selector → behavior on first click. Default: succeed. */
  clickBehavior?: Record<string, "succeed" | "throw">;
  /** Map of selector → behavior on first fill. Default: succeed. */
  fillBehavior?: Record<string, "succeed" | "throw">;
  /** Whether the success_selector waitFor resolves. Default: succeed. */
  successWaitForSucceeds?: boolean;
  /** Body text returned by `body.innerText()` after waitFor times out. */
  bodyTextOnTimeout?: string;
  /** Pre-recorded events to fire immediately after navigation. */
  fireRequests?: Array<{ url: string; method: string }>;
  /** Pre-recorded responses to fire. */
  fireResponses?: Array<{ url: string; status: number; body: string }>;
}

function makeFakePage(opts: FakePageOpts = {}): { page: Page } {
  const requestListeners: Array<(r: PwRequest) => void> = [];
  const responseListeners: Array<(r: PwResponse) => void> = [];

  const fakeBrowser = { newContext: async () => fakeCtx as unknown as BrowserContext } as unknown as ReturnType<
    BrowserContext["browser"]
  >;
  const fakeCtx = {
    close: async () => {},
    browser: () => fakeBrowser,
  } as unknown as BrowserContext;

  const fakePg = {
    context: () => fakeCtx,
    goto: async () => {
      // After navigation completes, fire any pre-recorded events synchronously.
      for (const r of opts.fireRequests ?? []) {
        const fakeReq = { url: () => r.url, method: () => r.method } as unknown as PwRequest;
        requestListeners.forEach((l) => l(fakeReq));
      }
      for (const r of opts.fireResponses ?? []) {
        const fakeRes = {
          url: () => r.url,
          status: () => r.status,
          text: async () => r.body,
        } as unknown as PwResponse;
        responseListeners.forEach((l) => l(fakeRes));
      }
      return null;
    },
    url: () => "http://fake/sign/tok",
    title: async () => "Sign",
    on: (event: string, handler: (...args: unknown[]) => void) => {
      if (event === "request") requestListeners.push(handler as (r: PwRequest) => void);
      if (event === "response") responseListeners.push(handler as (r: PwResponse) => void);
    },
    locator: (sel: string) => {
      const ops = {
        click: async () => {
          const behavior = opts.clickBehavior?.[sel] ?? "succeed";
          if (behavior === "throw") throw new Error(`fake click rejected: ${sel}`);
        },
        fill: async () => {
          const behavior = opts.fillBehavior?.[sel] ?? "succeed";
          if (behavior === "throw") throw new Error(`fake fill rejected: ${sel}`);
        },
        waitFor: async () => {
          if (opts.successWaitForSucceeds === false) throw new Error(`fake waitFor timed out: ${sel}`);
        },
        innerText: async () => opts.bodyTextOnTimeout ?? "",
      };
      return { ...ops, first: () => ops };
    },
    close: async () => {},
  } as unknown as Page;

  return { page: fakePg };
}

interface FakeProducerOpts {
  /** Throw on createCeremony? */
  createCeremonyThrows?: Error;
  /** Override the returned signUrl. */
  signUrl?: string;
  /** Throw on cancelCeremony? */
  cancelThrows?: Error;
}

function makeFakeProducer(opts: FakeProducerOpts = {}): { client: EsignProducerClient; cancelSpy: ReturnType<typeof vi.fn> } {
  const cancelSpy = vi.fn(async () => {
    if (opts.cancelThrows !== undefined) throw opts.cancelThrows;
    return { ceremonyId: "ceremony-1", status: "CANCELLED" };
  });
  const client = {
    createCeremony: async (): Promise<CreatedCeremony> => {
      if (opts.createCeremonyThrows !== undefined) throw opts.createCeremonyThrows;
      return {
        ceremonyId: "ceremony-1",
        status: "PENDING",
        purpose: "verify-smoke",
        createdAt: new Date().toISOString(),
        expiresAt: new Date().toISOString(),
        signers: [
          {
            signerId: "sig-1",
            role: "signer1",
            legalName: "Verify Signer One",
            email: "x@x",
            status: "PENDING",
            signUrl: opts.signUrl ?? "http://fake/sign/tok-1",
          },
        ],
      };
    },
    cancelCeremony: cancelSpy,
  } as unknown as EsignProducerClient;
  return { client, cancelSpy };
}

beforeEach(() => __clearTestHooks());
afterEach(() => __clearTestHooks());

describe("signing-ceremony-happy-path — gates", () => {
  it("SKIPs when expectations.signing_ceremony_happy_path is undefined", async () => {
    const ctx = makeCtx();
    const m = makeManifest({});
    const result = await signingCeremonyHappyPath.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("SKIPs when expectations.signing_ceremony_happy_path.enabled is false", async () => {
    const ctx = makeCtx();
    const m = makeManifest({ enabled: false });
    const result = await signingCeremonyHappyPath.run(ctx, m, "/", "desktop");
    expect(result.status).toBe("SKIP");
  });

  it("declares P0 (revenue-blocking)", () => {
    expect(signingCeremonyHappyPath.tier).toBe("P0");
  });
});

describe("signing-ceremony-happy-path — failure classifications", () => {
  it("FAIL with `producer_api_unreachable` when createCeremony throws", async () => {
    const { client, cancelSpy } = makeFakeProducer({ createCeremonyThrows: new EsignApiError(0, undefined, "network error") });
    __setTestHooks({ producerClient: client });
    const result = await signingCeremonyHappyPath.run(makeCtx(), makeManifest({ enabled: true }), "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe("producer_api_unreachable");
    // Cleanup didn't run because we never got a ceremonyId.
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it("FAIL with `web_layer_missing_savefields_call_before_commitsignature` on POST /sign 400 with structural-violation body (the eleet-esign 2026-04-24 incident)", async () => {
    const { client, cancelSpy } = makeFakeProducer({});
    const { page } = makeFakePage({
      successWaitForSucceeds: false,
      bodyTextOnTimeout: "Sign error",
      fireResponses: [
        {
          url: "http://fake/v1/public/signer/tok-1/sign",
          status: 400,
          body: '{"error":"structural_violation","message":"structural violation: required field \\"signer1_signature\\" is not yet saved for this signer"}',
        },
      ],
    });
    __setTestHooks({ producerClient: client, page });
    const result = await signingCeremonyHappyPath.run(makeCtx(), makeManifest({ enabled: true }), "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe(
      "web_layer_missing_savefields_call_before_commitsignature",
    );
    // Cleanup MUST have run.
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("FAIL with `skeleton_loading_ui_not_hidden_after_hydration` when waitFor times out and body still shows loading text", async () => {
    const { client, cancelSpy } = makeFakeProducer({});
    const { page } = makeFakePage({
      successWaitForSucceeds: false,
      bodyTextOnTimeout: "Loading your signing ceremony",
    });
    __setTestHooks({ producerClient: client, page });
    const result = await signingCeremonyHappyPath.run(makeCtx(), makeManifest({ enabled: true }), "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe(
      "skeleton_loading_ui_not_hidden_after_hydration",
    );
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("FAIL with `success_selector_timeout` when no skeleton text and no sign-error response", async () => {
    const { client, cancelSpy } = makeFakeProducer({});
    const { page } = makeFakePage({
      successWaitForSucceeds: false,
      bodyTextOnTimeout: "some unrelated UI",
    });
    __setTestHooks({ producerClient: client, page });
    const result = await signingCeremonyHappyPath.run(makeCtx(), makeManifest({ enabled: true }), "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe(
      "success_selector_timeout",
    );
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("FAIL with `web_layer_missing_savefields_call_before_commitsignature` on network ordering: /sign without preceding /fields", async () => {
    const { client, cancelSpy } = makeFakeProducer({});
    const { page } = makeFakePage({
      successWaitForSucceeds: true,
      // Fire ONLY a sign request, no fields request.
      fireRequests: [{ url: "http://fake/v1/public/signer/tok-1/sign", method: "POST" }],
    });
    __setTestHooks({ producerClient: client, page });
    const result = await signingCeremonyHappyPath.run(makeCtx(), makeManifest({ enabled: true }), "/", "desktop");
    expect(result.status).toBe("FAIL");
    expect((result.details as { suspected_root_cause: string }).suspected_root_cause).toBe(
      "web_layer_missing_savefields_call_before_commitsignature",
    );
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("PASS when fields PRECEDES sign and success_selector resolves", async () => {
    const { client, cancelSpy } = makeFakeProducer({});
    const { page } = makeFakePage({
      successWaitForSucceeds: true,
      // Fire fields THEN sign in correct order.
      fireRequests: [
        { url: "http://fake/v1/public/signer/tok-1/fields", method: "POST" },
        { url: "http://fake/v1/public/signer/tok-1/sign", method: "POST" },
      ],
    });
    __setTestHooks({ producerClient: client, page });
    const result = await signingCeremonyHappyPath.run(makeCtx(), makeManifest({ enabled: true }), "/", "desktop");
    expect(result.status).toBe("PASS");
    expect(result.issues).toEqual([]);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});

describe("signing-ceremony-happy-path — cleanup discipline", () => {
  it("cancelCeremony is called even when drive fails", async () => {
    const { client, cancelSpy } = makeFakeProducer({});
    const { page } = makeFakePage({
      successWaitForSucceeds: false,
      bodyTextOnTimeout: "Loading your signing ceremony",
    });
    __setTestHooks({ producerClient: client, page });
    await signingCeremonyHappyPath.run(makeCtx(), makeManifest({ enabled: true }), "/", "desktop");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledWith("ceremony-1");
  });

  it("cancelCeremony failure does NOT escalate to FAIL on its own; logs warn + stamps ceremony_cleanup_failed when no other classification exists", async () => {
    const { client } = makeFakeProducer({
      cancelThrows: new EsignApiError(500, undefined, "internal server error"),
    });
    const { page } = makeFakePage({
      successWaitForSucceeds: true,
      fireRequests: [
        { url: "http://fake/v1/public/signer/tok-1/fields", method: "POST" },
        { url: "http://fake/v1/public/signer/tok-1/sign", method: "POST" },
      ],
    });
    __setTestHooks({ producerClient: client, page });
    const result = await signingCeremonyHappyPath.run(makeCtx(), makeManifest({ enabled: true }), "/", "desktop");
    // Drive succeeded → still PASS; cleanup-failed only stamps when no classification was set.
    expect(result.status).toBe("PASS");
    const details = result.details as { suspected_root_cause?: string };
    expect(details?.suspected_root_cause).toBe("ceremony_cleanup_failed");
  });
});
