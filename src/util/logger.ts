import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

type Level = "debug" | "info" | "warn" | "error";

const LEVEL_WEIGHT: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

interface LoggerOptions {
  level?: Level;
  stream?: "stdout" | "stderr" | "none";
  bindings?: Record<string, unknown>;
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const threshold = LEVEL_WEIGHT[opts.level ?? (process.env["VERIFY_LOG_LEVEL"] as Level) ?? "info"];
  const stream = opts.stream ?? "stderr";
  const bindings = opts.bindings ?? {};

  function emit(level: Level, msg: string, meta?: Record<string, unknown>): void {
    if (LEVEL_WEIGHT[level] < threshold) return;
    if (stream === "none") return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...bindings, ...meta });
    if (stream === "stdout") process.stdout.write(line + "\n");
    else process.stderr.write(line + "\n");
  }

  return {
    debug: (msg, meta) => emit("debug", msg, meta),
    info: (msg, meta) => emit("info", msg, meta),
    warn: (msg, meta) => emit("warn", msg, meta),
    error: (msg, meta) => emit("error", msg, meta),
    child: (b) => createLogger({ ...opts, bindings: { ...bindings, ...b } }),
  };
}

export async function appendJsonLine(path: string, obj: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, JSON.stringify(obj) + "\n", "utf8");
}
