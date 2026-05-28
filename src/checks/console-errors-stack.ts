// v0.14.0 — pure stack-string parser for console-errors.
//
// Captures the three browser stack formats verify supports:
//   • V8        (Chromium/Node)   "    at func (file:line:col)"
//                                 "    at file:line:col"
//                                 "    at <anonymous>"
//                                 "    at func [as alias] (file:line:col)"
//   • Mozilla   (Firefox)         "func@file:line:col"
//                                 "func@file:line:col:more"        (rare)
//                                 "@file:line:col"                  (top-level)
//   • WebKit    (Safari)          "func@file:line:col"  (same as Moz)
//                                 "global code@file:line:col"
//
// Notes:
//   • Native frames ("at native", "[native code]") are dropped — they aren't
//     resolvable and would just dilute the top-of-stack signal.
//   • The first line of an Error's `.stack` may be the message itself
//     ("TypeError: x is undefined") — we skip lines that don't look like
//     frames.
//   • This is a PURE function. No I/O, no globals. Output is fed verbatim
//     into source-map resolution.

import type { RawFrame } from "../util/source-map.js";

// V8: indent + "at " + (function (location)) | location.
//   - func (file:line:col)
//   - file:line:col
// Function may be "Object.foo", "anonymous", "<anonymous>", or have
// "[as bar]" suffix. Location may include scheme (http://...).
const V8_FRAME = /^\s*at\s+(?:(?<func>.+?)\s+\()?(?<loc>[^()]+):(?<line>\d+):(?<col>\d+)\)?\s*$/;

// Mozilla/WebKit: function@location:line:col. Function may be empty.
const MOZ_FRAME = /^\s*(?<func>[^@]*?)@(?<loc>.+):(?<line>\d+):(?<col>\d+)\s*$/;

// Lines that aren't frames and shouldn't be parsed:
//   • the first message line ("TypeError: x is undefined")
//   • "    at native" / "[native code]"
//   • blank
function isNoise(line: string): boolean {
  if (line.trim() === "") return true;
  if (/^\s*at\s+native\s*$/.test(line)) return true;
  if (/\[native code\]/.test(line)) return true;
  return false;
}

/**
 * Parse a stack string into RawFrames. Returns an empty array for empty/null
 * input or if no recognizable frames are found. Never throws.
 *
 * The parser is engine-agnostic: each line is tried against V8 first, then
 * Mozilla/WebKit. Mixed stacks (which can happen when an error crosses an
 * SDK boundary) parse correctly line-by-line.
 */
export function parseStack(stack: string | undefined | null): RawFrame[] {
  if (stack === undefined || stack === null || stack === "") return [];
  const lines = stack.split("\n");
  const out: RawFrame[] = [];
  for (const rawLine of lines) {
    if (isNoise(rawLine)) continue;
    const v8 = V8_FRAME.exec(rawLine);
    if (v8 !== null && v8.groups !== undefined) {
      const fn = cleanFunction(v8.groups["func"]);
      const frame: RawFrame = {
        file: v8.groups["loc"]!,
        line: parseInt(v8.groups["line"]!, 10),
        column: parseInt(v8.groups["col"]!, 10),
        raw: rawLine,
      };
      if (fn !== undefined) frame.function = fn;
      out.push(frame);
      continue;
    }
    const moz = MOZ_FRAME.exec(rawLine);
    if (moz !== null && moz.groups !== undefined) {
      const fn = cleanFunction(moz.groups["func"]);
      const frame: RawFrame = {
        file: moz.groups["loc"]!,
        line: parseInt(moz.groups["line"]!, 10),
        column: parseInt(moz.groups["col"]!, 10),
        raw: rawLine,
      };
      if (fn !== undefined) frame.function = fn;
      out.push(frame);
      continue;
    }
    // Lines that look like the message ("TypeError: x") — silently skip.
  }
  return out;
}

function cleanFunction(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const trimmed = name.trim();
  if (trimmed === "" || trimmed === "<anonymous>" || trimmed === "anonymous") return undefined;
  // Strip V8's "[as alias]" suffix — the real name is what we want.
  return trimmed.replace(/\s*\[as\s+[^\]]+\]\s*$/, "");
}
