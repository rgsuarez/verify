import { describe, expect, it } from "vitest";

const PATTERNS: Array<{ re: RegExp; name: string }> = [
  { re: /\{\{\s*[A-Za-z_][\w.]*\s*\}\}/g, name: "mustache-token" },
  { re: /(?<![$@])\$\{[A-Za-z_][\w.]*\}/g, name: "template-literal" },
  { re: /(?<!\$)\bundefined\b/g, name: "literal-undefined" },
];

function matches(text: string): string[] {
  const out: string[] = [];
  for (const { re } of PATTERNS) {
    const m = text.match(re);
    if (m !== null) out.push(...m);
  }
  return out;
}

describe("unrendered-tokens: regex patterns", () => {
  it("matches bare {{mustache}} leaks", () => {
    expect(matches("Hello {{user.name}} welcome!")).toEqual(["{{user.name}}"]);
  });

  it("matches bare ${template.literal} leaks", () => {
    expect(matches("Your balance: ${account.balance}")).toEqual(["${account.balance}"]);
  });

  it("matches isolated 'undefined' in visible text", () => {
    expect(matches("Your order total is undefined")).toEqual(["undefined"]);
  });

  it("does NOT match React Server Component marker $undefined", () => {
    expect(matches("{\"$\":\"$undefined\",\"children\":[]}")).toEqual([]);
  });

  it("does NOT match $undefined even when adjacent to real words", () => {
    expect(matches("Some content $undefined other stuff")).toEqual([]);
  });

  it("matches real 'undefined' in text that also contains $undefined elsewhere", () => {
    const input = "payload: $undefined | status: undefined";
    expect(matches(input)).toEqual(["undefined"]);
  });

  it("does NOT match shell variable ${VAR} in visible code blocks when prefixed with @ (email-like) or $ (escape)", () => {
    expect(matches("use @${foo} carefully")).toEqual([]);
    expect(matches("escape $${pattern}")).toEqual([]);
  });

  it("still catches plain template-literal leak", () => {
    expect(matches("hello ${username}!")).toEqual(["${username}"]);
  });
});
