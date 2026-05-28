import { describe, expect, it } from "vitest";

import { aggregateEvents, parseFleetEventLine, renderFleetTable } from "../../src/fleet/aggregate.js";

function ev(
  ts: string,
  project_id: string,
  env: string,
  status: "PASS" | "FAIL" | "ERROR",
  opts: { fingerprint?: string; duration_ms?: number } = {},
): string {
  return JSON.stringify({
    ts,
    project_id,
    env,
    status,
    duration_ms: opts.duration_ms ?? 1000,
    fingerprint: opts.fingerprint ?? `verify:${project_id}:${env}:`,
    run_dir: `/tmp/runs/${project_id}/${ts}`,
  });
}

describe("parseFleetEventLine", () => {
  it("parses a well-formed line", () => {
    const line = ev("2026-04-14T09:00:00Z", "nc", "prod", "PASS");
    const parsed = parseFleetEventLine(line);
    expect(parsed).not.toBeNull();
    expect(parsed!.project_id).toBe("nc");
  });

  it("returns null on blank lines", () => {
    expect(parseFleetEventLine("")).toBeNull();
    expect(parseFleetEventLine("   ")).toBeNull();
  });

  it("returns null on malformed JSON", () => {
    expect(parseFleetEventLine("{not valid json")).toBeNull();
  });

  it("returns null on missing required fields", () => {
    expect(parseFleetEventLine(JSON.stringify({ ts: "x", project_id: "y" }))).toBeNull();
  });

  it("returns null on invalid status value", () => {
    const line = JSON.stringify({
      ts: "2026-04-14T09:00:00Z",
      project_id: "x",
      env: "prod",
      status: "UNKNOWN",
      duration_ms: 1,
      fingerprint: "f",
      run_dir: "/",
    });
    expect(parseFleetEventLine(line)).toBeNull();
  });
});

describe("aggregateEvents", () => {
  it("empty lines → empty output", () => {
    expect(aggregateEvents([])).toEqual([]);
  });

  it("single PASS → summary with streak=1, pass_rate=1", () => {
    const lines = [ev("2026-04-14T09:00:00Z", "nc", "prod", "PASS")];
    const [s] = aggregateEvents(lines);
    expect(s?.last_status).toBe("PASS");
    expect(s?.streak).toBe(1);
    expect(s?.pass_rate).toBe(1);
    expect(s?.last_fail_fingerprint).toBeNull();
  });

  it("three PASS then FAIL → last_status=FAIL, streak=1, pass_rate=0.75", () => {
    const lines = [
      ev("2026-04-14T09:00:00Z", "nc", "prod", "PASS"),
      ev("2026-04-14T10:00:00Z", "nc", "prod", "PASS"),
      ev("2026-04-14T11:00:00Z", "nc", "prod", "PASS"),
      ev("2026-04-14T12:00:00Z", "nc", "prod", "FAIL", { fingerprint: "verify:nc:prod:canonical-host" }),
    ];
    const [s] = aggregateEvents(lines);
    expect(s?.last_status).toBe("FAIL");
    expect(s?.streak).toBe(1);
    expect(s?.pass_rate).toBe(0.75);
    expect(s?.last_fail_fingerprint).toBe("verify:nc:prod:canonical-host");
  });

  it("consecutive matches compute streak correctly", () => {
    const lines = [
      ev("2026-04-14T09:00:00Z", "nc", "prod", "FAIL"),
      ev("2026-04-14T10:00:00Z", "nc", "prod", "PASS"),
      ev("2026-04-14T11:00:00Z", "nc", "prod", "PASS"),
      ev("2026-04-14T12:00:00Z", "nc", "prod", "PASS"),
    ];
    const [s] = aggregateEvents(lines);
    expect(s?.streak).toBe(3);
  });

  it("groups by (project, env) — two envs = two summaries", () => {
    const lines = [
      ev("2026-04-14T09:00:00Z", "my-app", "prod_portal", "PASS"),
      ev("2026-04-14T09:00:00Z", "my-app", "prod_marketing", "PASS"),
      ev("2026-04-14T09:00:00Z", "my-app", "prod_admin", "PASS"),
    ];
    expect(aggregateEvents(lines)).toHaveLength(3);
  });

  it("--since filter drops old events", () => {
    const lines = [
      ev("2026-04-01T09:00:00Z", "nc", "prod", "FAIL"),
      ev("2026-04-14T09:00:00Z", "nc", "prod", "PASS"),
    ];
    const summaries = aggregateEvents(lines, { sinceIso: "2026-04-10T00:00:00Z" });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.run_count).toBe(1);
    expect(summaries[0]?.last_status).toBe("PASS");
  });

  it("--project filter scopes to one project", () => {
    const lines = [
      ev("2026-04-14T09:00:00Z", "nc", "prod", "PASS"),
      ev("2026-04-14T09:00:00Z", "my-app", "prod_portal", "FAIL"),
    ];
    const summaries = aggregateEvents(lines, { project: "nc" });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.project_id).toBe("nc");
  });

  it("skips malformed lines without crashing", () => {
    const lines = [
      ev("2026-04-14T09:00:00Z", "nc", "prod", "PASS"),
      "garbage line",
      "{broken json",
      "",
    ];
    const summaries = aggregateEvents(lines);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.run_count).toBe(1);
  });

  it("sorts failing envs before passing ones", () => {
    const lines = [
      ev("2026-04-14T09:00:00Z", "aaa", "prod", "PASS"),
      ev("2026-04-14T09:00:00Z", "zzz", "prod", "FAIL"),
    ];
    const summaries = aggregateEvents(lines);
    expect(summaries[0]?.project_id).toBe("zzz");
    expect(summaries[1]?.project_id).toBe("aaa");
  });
});

describe("renderFleetTable", () => {
  it("emits a header + one row per env", () => {
    const lines = [
      ev("2026-04-14T09:00:00Z", "nc", "prod", "PASS"),
      ev("2026-04-14T09:00:00Z", "my-app", "prod_portal", "FAIL"),
    ];
    const rendered = renderFleetTable(aggregateEvents(lines), "2026-04-14T10:00:00Z");
    expect(rendered).toContain("PROJECT");
    expect(rendered).toContain("nc");
    expect(rendered).toContain("my-app");
    expect(rendered).toContain("✓ PASS");
    expect(rendered).toContain("✗ FAIL");
  });

  it("prints a helpful message when no events exist", () => {
    const rendered = renderFleetTable([], "2026-04-14T10:00:00Z");
    expect(rendered).toContain("no runs recorded");
  });
});
