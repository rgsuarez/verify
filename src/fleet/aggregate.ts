/**
 * Fleet observability reducer. Pure function — reads the JSONL event feed
 * written by orchestrator.appendEvent() on every run, groups by (project, env),
 * surfaces current status, streak, pass rate, and latest failure fingerprint.
 *
 * Stateless. Takes event lines in, returns a summary array out. All time
 * math is done against an injectable `now` for testability.
 */

export type FleetStatus = "PASS" | "PASS_WITH_WARNINGS" | "FAIL" | "ERROR";

export interface FleetEvent {
  ts: string;
  project_id: string;
  env: string;
  status: FleetStatus;
  duration_ms: number;
  fingerprint: string;
  run_dir: string;
}

export interface FleetSummary {
  project_id: string;
  env: string;
  last_run_ts: string;
  last_status: FleetStatus;
  last_duration_ms: number;
  last_fail_fingerprint: string | null;
  last_fail_ts: string | null;
  /** Number of consecutive most-recent runs with `last_status`. */
  streak: number;
  /** Fraction of runs in the observed window that PASSed (0..1). */
  pass_rate: number;
  /** Total runs counted in this summary (after any time filter). */
  run_count: number;
}

export interface FleetAggregateOptions {
  /** Filter to events newer than this ISO timestamp. */
  sinceIso?: string;
  /** Filter to a single project_id. */
  project?: string;
  /** Injectable clock for tests. */
  now?: () => Date;
}

/**
 * Parse one JSONL line into a typed event. Returns null on anything malformed —
 * fleet aggregation should never crash on a bad line, just skip it.
 */
export function parseFleetEventLine(line: string): FleetEvent | null {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("//")) return null;
  try {
    const obj = JSON.parse(trimmed) as Partial<FleetEvent> & Record<string, unknown>;
    if (
      typeof obj.ts !== "string" ||
      typeof obj.project_id !== "string" ||
      typeof obj.env !== "string" ||
      (obj.status !== "PASS" &&
        obj.status !== "PASS_WITH_WARNINGS" &&
        obj.status !== "FAIL" &&
        obj.status !== "ERROR") ||
      typeof obj.duration_ms !== "number" ||
      typeof obj.fingerprint !== "string" ||
      typeof obj.run_dir !== "string"
    ) {
      return null;
    }
    return obj as FleetEvent;
  } catch {
    return null;
  }
}

export function aggregateEvents(rawLines: string[], opts: FleetAggregateOptions = {}): FleetSummary[] {
  const sinceMs =
    opts.sinceIso !== undefined && !Number.isNaN(Date.parse(opts.sinceIso)) ? Date.parse(opts.sinceIso) : null;

  const events: FleetEvent[] = [];
  for (const line of rawLines) {
    const ev = parseFleetEventLine(line);
    if (ev === null) continue;
    if (opts.project !== undefined && ev.project_id !== opts.project) continue;
    if (sinceMs !== null && Date.parse(ev.ts) < sinceMs) continue;
    events.push(ev);
  }

  // Bucket by (project, env).
  const groups = new Map<string, FleetEvent[]>();
  for (const ev of events) {
    const key = `${ev.project_id}\x00${ev.env}`;
    let bucket = groups.get(key);
    if (bucket === undefined) {
      bucket = [];
      groups.set(key, bucket);
    }
    bucket.push(ev);
  }

  const out: FleetSummary[] = [];
  for (const bucket of groups.values()) {
    // Sort ascending by ts; most-recent is last element.
    bucket.sort((a, b) => a.ts.localeCompare(b.ts));
    const last = bucket[bucket.length - 1]!;

    // Streak: how many consecutive most-recent events match `last.status`.
    let streak = 0;
    for (let i = bucket.length - 1; i >= 0; i -= 1) {
      if (bucket[i]!.status !== last.status) break;
      streak += 1;
    }

    // Pass rate: fraction of runs where the gate passed. Coherence-contract
    // alignment (v0.11.1+): PASS_WITH_WARNINGS counts as gate-passed because
    // it's exit-0 — the consumer opted into tolerating those failures.
    const passCount = bucket.filter((e) => e.status === "PASS" || e.status === "PASS_WITH_WARNINGS").length;
    const passRate = bucket.length === 0 ? 0 : passCount / bucket.length;

    // Last failure: most-recent event whose gate tripped (FAIL) or where the
    // runner itself broke (ERROR). PASS_WITH_WARNINGS does NOT count — its
    // gate passed.
    let lastFail: FleetEvent | null = null;
    for (let i = bucket.length - 1; i >= 0; i -= 1) {
      const ev = bucket[i]!;
      if (ev.status === "FAIL" || ev.status === "ERROR") {
        lastFail = ev;
        break;
      }
    }

    out.push({
      project_id: last.project_id,
      env: last.env,
      last_run_ts: last.ts,
      last_status: last.status,
      last_duration_ms: last.duration_ms,
      last_fail_fingerprint: lastFail?.fingerprint ?? null,
      last_fail_ts: lastFail?.ts ?? null,
      streak,
      pass_rate: passRate,
      run_count: bucket.length,
    });
  }

  // Sort: gate-tripped first (worst), then renderer-order alphabetical.
  // PASS_WITH_WARNINGS sits between FAIL and PASS — it passed the gate but
  // surfaces tolerated noise worth reviewing.
  const statusWeight: Record<FleetSummary["last_status"], number> = {
    ERROR: 0,
    FAIL: 1,
    PASS_WITH_WARNINGS: 2,
    PASS: 3,
  };
  out.sort((a, b) => {
    const wa = statusWeight[a.last_status];
    const wb = statusWeight[b.last_status];
    if (wa !== wb) return wa - wb;
    if (a.project_id !== b.project_id) return a.project_id.localeCompare(b.project_id);
    return a.env.localeCompare(b.env);
  });

  return out;
}

/**
 * Render a fleet summary as a human-readable terminal table. The columns are
 * fixed-width to keep parsing possible for CI scrapers while staying readable.
 */
export function renderFleetTable(summaries: FleetSummary[], nowIso: string): string {
  if (summaries.length === 0) {
    return "verify fleet — no runs recorded yet. Run `verify run` somewhere to populate ~/.verify/events.jsonl.\n";
  }
  const totalRuns = summaries.reduce((sum, s) => sum + s.run_count, 0);
  const envs = summaries.length;
  const projects = new Set(summaries.map((s) => s.project_id)).size;

  const lines: string[] = [];
  lines.push(
    `verify fleet  — ${nowIso}  ·  ${projects} project${projects === 1 ? "" : "s"} / ${envs} env${envs === 1 ? "" : "s"} / ${totalRuns} run${totalRuns === 1 ? "" : "s"}`,
  );
  lines.push("");
  lines.push(
    [
      "PROJECT".padEnd(14),
      "ENV".padEnd(18),
      "LAST RUN".padEnd(22),
      "STATUS".padEnd(8),
      "STREAK".padEnd(8),
      "PASS%".padEnd(7),
      "LAST FAIL",
    ].join(" "),
  );
  for (const s of summaries) {
    const glyph =
      s.last_status === "PASS"
        ? "✓"
        : s.last_status === "PASS_WITH_WARNINGS"
          ? "⚠"
          : s.last_status === "FAIL"
            ? "✗"
            : "!";
    const pct = `${Math.round(s.pass_rate * 100)}%`;
    const lastFail = s.last_fail_ts === null ? "—" : `${s.last_fail_ts.slice(0, 16).replace("T", " ")}`;
    lines.push(
      [
        s.project_id.padEnd(14),
        s.env.padEnd(18),
        s.last_run_ts.slice(0, 19).replace("T", " ").padEnd(22),
        `${glyph} ${s.last_status}`.padEnd(8),
        String(s.streak).padEnd(8),
        pct.padEnd(7),
        lastFail,
      ].join(" "),
    );
  }
  return lines.join("\n") + "\n";
}
