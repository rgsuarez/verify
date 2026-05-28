import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  appendCharge,
  appendRefundResult,
  type ChargeEntry,
  ensureAuditLogDir,
  findUnrefunded,
  lastSuccessfulChargeForRoute,
  readAllEntries,
} from "../../src/util/stripe-audit-log.js";

let workdir: string;

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), "verify-stripe-audit-"));
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

function mkCharge(overrides: Partial<ChargeEntry> = {}): ChargeEntry {
  return {
    ts: "2026-04-21T10:00:00.000Z",
    mode: "live",
    project: "my-app",
    env: "prod_portal",
    route: "/guest-checkout",
    payment_intent: "pi_live_abc123",
    amount_cents: 100,
    currency: "usd",
    refund: null,
    refund_status: null,
    refund_attempted: 0,
    refund_failure_reason: null,
    agent_session: "verify-run-1",
    ...overrides,
  };
}

describe("util/stripe-audit-log", () => {
  describe("ensureAuditLogDir", () => {
    it("creates .verify-cache/stripe and returns charges.jsonl path", async () => {
      const path = await ensureAuditLogDir(workdir);
      expect(path).toBe(join(workdir, ".verify-cache/stripe/charges.jsonl"));
      const dirStat = await stat(join(workdir, ".verify-cache/stripe"));
      expect(dirStat.isDirectory()).toBe(true);
    });
  });

  describe("appendCharge + readAllEntries round-trip", () => {
    it("writes one JSONL line per charge; reads back correctly", async () => {
      await appendCharge(mkCharge({ payment_intent: "pi_1" }), workdir);
      await appendCharge(mkCharge({ payment_intent: "pi_2", amount_cents: 250 }), workdir);
      const all = await readAllEntries(workdir);
      expect(all.length).toBe(2);
      expect(all[0]?.payment_intent).toBe("pi_1");
      expect(all[1]?.payment_intent).toBe("pi_2");
      expect(all[1]?.amount_cents).toBe(250);
    });

    it("returns [] when log file does not exist", async () => {
      const all = await readAllEntries(workdir);
      expect(all).toEqual([]);
    });

    it("skips malformed lines without crashing", async () => {
      const path = await ensureAuditLogDir(workdir);
      await writeFile(path, '{"valid":"first"}\n{not valid json\n{"payment_intent":"pi_real","amount_cents":100}\n', "utf8");
      const all = await readAllEntries(workdir);
      expect(all.length).toBe(1);
      expect(all[0]?.payment_intent).toBe("pi_real");
    });

    it("ignores blank lines", async () => {
      const path = await ensureAuditLogDir(workdir);
      await writeFile(path, '\n\n{"payment_intent":"pi_x","amount_cents":100}\n\n', "utf8");
      const all = await readAllEntries(workdir);
      expect(all.length).toBe(1);
    });
  });

  describe("appendRefundResult", () => {
    it("writes a follow-up line with refund_attempted incremented", async () => {
      await appendCharge(mkCharge({ payment_intent: "pi_1" }), workdir);
      await appendRefundResult(
        "pi_1",
        {
          refund: "re_1",
          refund_status: "succeeded",
          refund_failure_reason: null,
          agent_session: "verify-run-2",
        },
        workdir,
      );
      const all = await readAllEntries(workdir);
      expect(all.length).toBe(2);
      expect(all[1]?.refund).toBe("re_1");
      expect(all[1]?.refund_status).toBe("succeeded");
      expect(all[1]?.refund_attempted).toBe(1);
      expect(all[1]?.agent_session).toBe("verify-run-2");
    });

    it("can be called multiple times (each attempt increments)", async () => {
      await appendCharge(mkCharge({ payment_intent: "pi_1" }), workdir);
      await appendRefundResult(
        "pi_1",
        { refund: null, refund_status: "failed", refund_failure_reason: "network down", agent_session: "v1" },
        workdir,
      );
      await appendRefundResult(
        "pi_1",
        { refund: null, refund_status: "failed", refund_failure_reason: "still down", agent_session: "v2" },
        workdir,
      );
      const all = await readAllEntries(workdir);
      expect(all.length).toBe(3);
      expect(all[1]?.refund_attempted).toBe(1);
      expect(all[2]?.refund_attempted).toBe(2);
    });

    it("throws if no prior charge entry exists", async () => {
      await expect(
        appendRefundResult(
          "pi_unknown",
          { refund: "re_x", refund_status: "succeeded", refund_failure_reason: null, agent_session: "v" },
          workdir,
        ),
      ).rejects.toThrow(/no prior charge entry/);
    });
  });

  describe("findUnrefunded", () => {
    it("returns charges with refund:null and attempts < max", async () => {
      await appendCharge(mkCharge({ payment_intent: "pi_a" }), workdir);
      await appendCharge(mkCharge({ payment_intent: "pi_b" }), workdir);
      await appendRefundResult(
        "pi_b",
        { refund: "re_b", refund_status: "succeeded", refund_failure_reason: null, agent_session: "v" },
        workdir,
      );
      const unrefunded = await findUnrefunded(3, workdir);
      expect(unrefunded.length).toBe(1);
      expect(unrefunded[0]?.payment_intent).toBe("pi_a");
    });

    it("excludes charges that have hit max attempts", async () => {
      await appendCharge(mkCharge({ payment_intent: "pi_a" }), workdir);
      for (let i = 0; i < 3; i += 1) {
        await appendRefundResult(
          "pi_a",
          { refund: null, refund_status: "failed", refund_failure_reason: "x", agent_session: "v" },
          workdir,
        );
      }
      const unrefunded = await findUnrefunded(3, workdir);
      expect(unrefunded.length).toBe(0);
    });

    it("ignores test-mode entries (only live mode is tracked for refund)", async () => {
      await appendCharge(mkCharge({ payment_intent: "pi_test_a", mode: "test" }), workdir);
      const unrefunded = await findUnrefunded(3, workdir);
      expect(unrefunded.length).toBe(0);
    });

    it("uses LATEST entry per payment_intent to determine refund state", async () => {
      // Charge created → refund attempt FAILED → another refund attempt SUCCEEDED
      await appendCharge(mkCharge({ payment_intent: "pi_a" }), workdir);
      await appendRefundResult(
        "pi_a",
        { refund: null, refund_status: "failed", refund_failure_reason: "x", agent_session: "v1" },
        workdir,
      );
      await appendRefundResult(
        "pi_a",
        { refund: "re_a", refund_status: "succeeded", refund_failure_reason: null, agent_session: "v2" },
        workdir,
      );
      const unrefunded = await findUnrefunded(3, workdir);
      expect(unrefunded.length).toBe(0);
    });
  });

  describe("lastSuccessfulChargeForRoute", () => {
    it("returns the most-recent matching charge", async () => {
      await appendCharge(mkCharge({ payment_intent: "pi_old", ts: "2026-04-20T10:00:00.000Z" }), workdir);
      await appendCharge(mkCharge({ payment_intent: "pi_new", ts: "2026-04-21T10:00:00.000Z" }), workdir);
      const last = await lastSuccessfulChargeForRoute("my-app", "prod_portal", "/guest-checkout", workdir);
      expect(last?.payment_intent).toBe("pi_new");
    });

    it("filters by project + env + route", async () => {
      await appendCharge(mkCharge({ payment_intent: "pi_a", project: "my-app" }), workdir);
      await appendCharge(mkCharge({ payment_intent: "pi_b", project: "nc" }), workdir);
      const last = await lastSuccessfulChargeForRoute("my-app", "prod_portal", "/guest-checkout", workdir);
      expect(last?.payment_intent).toBe("pi_a");
    });

    it("returns null when no matching charge exists", async () => {
      const last = await lastSuccessfulChargeForRoute("nope", "x", "/y", workdir);
      expect(last).toBeNull();
    });

    it("ignores test-mode entries", async () => {
      await appendCharge(mkCharge({ payment_intent: "pi_t", mode: "test" }), workdir);
      const last = await lastSuccessfulChargeForRoute("my-app", "prod_portal", "/guest-checkout", workdir);
      expect(last).toBeNull();
    });
  });

  describe("storage path", () => {
    it("audit log file lives at .verify-cache/stripe/charges.jsonl", async () => {
      await appendCharge(mkCharge(), workdir);
      const content = await readFile(join(workdir, ".verify-cache/stripe/charges.jsonl"), "utf8");
      expect(content).toContain("pi_live_abc123");
    });
  });
});
