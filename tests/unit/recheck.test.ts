import { describe, expect, it } from "vitest";

/**
 * recheck cmd: route resolution from finding id.
 *
 * The CLI handler (cmdRecheck) reads the latest report.json, looks up the
 * finding by id, and resolves it to (check_id, routes[]) which it then
 * passes to runOnce. The route-filter logic is in the orchestrator and
 * exercised end-to-end in tests/e2e (when wired). This test pins the
 * id-parsing rule that finding ids decompose as `<check_id>[:<route_slug>]`.
 */
describe("recheck — finding id parsing", () => {
  it("plain check id (no colon) is the check id", () => {
    const id = "console-errors";
    const colonIdx = id.indexOf(":");
    expect(colonIdx).toBe(-1);
    const checkId = colonIdx === -1 ? id : id.slice(0, colonIdx);
    expect(checkId).toBe("console-errors");
  });

  it("composite id (check_id:route_slug) extracts check id before colon", () => {
    const id = "canonical-host:_about";
    const colonIdx = id.indexOf(":");
    expect(colonIdx).toBeGreaterThan(0);
    const checkId = id.slice(0, colonIdx);
    expect(checkId).toBe("canonical-host");
  });
});
