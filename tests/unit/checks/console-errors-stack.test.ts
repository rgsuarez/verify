import { describe, expect, it } from "vitest";

import { parseStack } from "../../../src/checks/console-errors-stack.js";

describe("parseStack — V8 (Chromium)", () => {
  it("parses a typical V8 stack with function names + URLs", () => {
    const stack = `TypeError: Cannot read properties of undefined (reading 'slice')
    at AgreementCard (https://app.eleet.ai/assets/chunk-ABC.js:1:14)
    at Agreements (https://app.eleet.ai/assets/chunk-ABC.js:1:200)
    at renderWithHooks (https://app.eleet.ai/assets/react.js:5:12345)`;
    const frames = parseStack(stack);
    expect(frames).toHaveLength(3);
    expect(frames[0]).toMatchObject({
      file: "https://app.eleet.ai/assets/chunk-ABC.js",
      line: 1,
      column: 14,
      function: "AgreementCard",
    });
    expect(frames[2]).toMatchObject({
      file: "https://app.eleet.ai/assets/react.js",
      function: "renderWithHooks",
    });
  });

  it("parses anonymous V8 frames (no function)", () => {
    const stack = `Error: x
    at https://x.test/inline.js:42:7
    at https://x.test/inline.js:99:1`;
    const frames = parseStack(stack);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ file: "https://x.test/inline.js", line: 42, column: 7 });
    expect(frames[0]?.function).toBeUndefined();
  });

  it("strips [as alias] suffix from V8 frame functions", () => {
    const stack = `Error
    at Object.handler [as onClick] (https://x.test/app.js:10:5)`;
    const frames = parseStack(stack);
    expect(frames[0]?.function).toBe("Object.handler");
  });

  it("parses V8 anonymous inline frame with file='<anonymous>'", () => {
    const stack = `Error
    at <anonymous>:1:5`;
    const frames = parseStack(stack);
    // The engine treats <anonymous> as the pseudo-file; we preserve it raw.
    // source-map resolver will fail to fetch and stamp source_mapped: false.
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ file: "<anonymous>", line: 1, column: 5 });
    expect(frames[0]?.function).toBeUndefined();
  });

  it("drops 'at native' frames", () => {
    const stack = `Error
    at Array.forEach (native)
    at app (https://x.test/app.js:1:1)`;
    const frames = parseStack(stack);
    // 'at Array.forEach (native)' is matched by V8 regex but loc='native' has no :line:col.
    // Falls through to Mozilla regex (which doesn't match either) — dropped silently.
    expect(frames).toHaveLength(1);
    expect(frames[0]?.file).toBe("https://x.test/app.js");
  });
});

describe("parseStack — Mozilla / WebKit", () => {
  it("parses a typical Firefox stack", () => {
    const stack = `AgreementCard@https://app.eleet.ai/assets/chunk-ABC.js:1:14
Agreements@https://app.eleet.ai/assets/chunk-ABC.js:1:200
renderWithHooks@https://app.eleet.ai/assets/react.js:5:12345`;
    const frames = parseStack(stack);
    expect(frames).toHaveLength(3);
    expect(frames[0]).toMatchObject({
      file: "https://app.eleet.ai/assets/chunk-ABC.js",
      line: 1,
      column: 14,
      function: "AgreementCard",
    });
  });

  it("parses Mozilla top-level @ (no function)", () => {
    const stack = `@https://x.test/main.js:5:1`;
    const frames = parseStack(stack);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ file: "https://x.test/main.js", line: 5, column: 1 });
    expect(frames[0]?.function).toBeUndefined();
  });

  it("parses Safari 'global code' label", () => {
    const stack = `global code@https://x.test/main.js:5:1`;
    const frames = parseStack(stack);
    expect(frames[0]?.function).toBe("global code");
  });
});

describe("parseStack — edge cases", () => {
  it("returns [] for undefined / null / empty input", () => {
    expect(parseStack(undefined)).toEqual([]);
    expect(parseStack(null)).toEqual([]);
    expect(parseStack("")).toEqual([]);
  });

  it("skips the first message line of a typical Error.stack", () => {
    const stack = `TypeError: x is undefined
    at f (https://x.test/a.js:1:1)`;
    const frames = parseStack(stack);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.function).toBe("f");
  });

  it("returns [] when stack has no recognizable frames", () => {
    expect(parseStack("just a message\nnot a stack")).toEqual([]);
  });

  it("preserves the raw line text per frame for diagnostic logging", () => {
    const stack = `Error\n    at f (https://x.test/a.js:1:1)`;
    const frames = parseStack(stack);
    expect(frames[0]?.raw).toContain("at f (https://x.test/a.js:1:1)");
  });

  it("handles port + path in the URL", () => {
    const stack = `Error\n    at f (http://localhost:3001/assets/main.js:42:7)`;
    const frames = parseStack(stack);
    expect(frames[0]).toMatchObject({
      file: "http://localhost:3001/assets/main.js",
      line: 42,
      column: 7,
    });
  });

  it("parses mixed-engine stacks line-by-line", () => {
    const stack = `Error: x
    at v8Frame (https://x.test/v8.js:1:1)
mozFrame@https://x.test/moz.js:2:2`;
    const frames = parseStack(stack);
    expect(frames).toHaveLength(2);
    expect(frames[0]?.file).toBe("https://x.test/v8.js");
    expect(frames[1]?.file).toBe("https://x.test/moz.js");
  });
});
