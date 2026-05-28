import { describe, expect, it } from "vitest";

import { createRetryBudget, isInfraError, withInfraRetry } from "../../src/util/retry.js";

describe("isInfraError", () => {
  it("classifies Playwright net:: errors as infra", () => {
    expect(isInfraError(new Error("net::ERR_NETWORK_CHANGED at goto"))).toBe(true);
    expect(isInfraError(new Error("net::ERR_CONNECTION_RESET"))).toBe(true);
  });

  it("classifies node fetch failures as infra", () => {
    expect(isInfraError(new TypeError("fetch failed"))).toBe(true);
  });

  it("classifies DNS failures as infra", () => {
    expect(isInfraError(new Error("getaddrinfo ENOTFOUND api.example.com"))).toBe(true);
    expect(isInfraError(new Error("EAI_AGAIN"))).toBe(true);
  });

  it("does NOT classify assertion/logic errors as infra", () => {
    expect(isInfraError(new Error("expected 'a' to equal 'b'"))).toBe(false);
    expect(isInfraError(new Error("element not found: [data-testid=x]"))).toBe(false);
  });

  it("does NOT classify HTTP status responses as infra (4xx/5xx are real responses)", () => {
    expect(isInfraError(new Error("HTTP 500 Internal Server Error"))).toBe(false);
    expect(isInfraError(new Error("404 Not Found"))).toBe(false);
  });

  it("handles null/undefined gracefully", () => {
    expect(isInfraError(null)).toBe(false);
    expect(isInfraError(undefined)).toBe(false);
  });
});

describe("withInfraRetry", () => {
  it("returns successful result without retry", async () => {
    let calls = 0;
    const result = await withInfraRetry(
      () => {
        calls += 1;
        return Promise.resolve("ok");
      },
      { label: "test" },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(1);
  });

  it("retries on infra error, succeeds on second attempt", async () => {
    let calls = 0;
    const budget = createRetryBudget(8);
    const result = await withInfraRetry(
      () => {
        calls += 1;
        if (calls < 2) return Promise.reject(new Error("net::ERR_NETWORK_CHANGED"));
        return Promise.resolve("ok");
      },
      { label: "test", budget },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(2);
    expect(budget.attempted).toBe(1);
    expect(budget.succeeded).toBe(1);
  });

  it("does NOT retry on assertion error — propagates immediately", async () => {
    let calls = 0;
    await expect(
      withInfraRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error("assertion failed: x !== y"));
        },
        { label: "test" },
      ),
    ).rejects.toThrow(/assertion failed/);
    expect(calls).toBe(1);
  });

  it("gives up after max attempts (default 3) on persistent infra error", async () => {
    let calls = 0;
    await expect(
      withInfraRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error("net::ERR_CONNECTION_REFUSED"));
        },
        { label: "test" },
      ),
    ).rejects.toThrow(/CONNECTION_REFUSED/);
    expect(calls).toBe(3);
  });

  it("respects budget — stops retrying when budget exhausted", async () => {
    let calls = 0;
    const budget = createRetryBudget(1); // only 1 retry allowed run-wide
    await expect(
      withInfraRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error("net::ERR_NETWORK_CHANGED"));
        },
        { label: "first call", budget },
      ),
    ).rejects.toThrow();
    expect(budget.attempted).toBe(1); // consumed all budget
    expect(calls).toBe(2); // initial + 1 retry

    calls = 0;
    // Second call: budget now exhausted, no retries at all
    await expect(
      withInfraRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error("net::ERR_NETWORK_CHANGED"));
        },
        { label: "second call", budget },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1); // no retry consumed
  });

  it("succeeded counter only increments when call finally succeeds after retry", async () => {
    const budget = createRetryBudget(8);
    let calls = 0;
    await withInfraRetry(
      () => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error("net::ERR_TIMED_OUT"));
        return Promise.resolve("ok");
      },
      { label: "t", budget },
    );
    expect(budget.succeeded).toBe(1);

    // A call that doesn't need retry doesn't bump succeeded
    await withInfraRetry(() => Promise.resolve("clean"), { label: "clean", budget });
    expect(budget.succeeded).toBe(1);
  });
});
