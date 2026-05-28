import { describe, expect, it } from "vitest";

import {
  compareOrigins,
  deriveServerOrigin,
  isCrossOrigin,
  isSameOrigin,
  parseOriginSafe,
} from "../../src/util/origin.js";

describe("util/origin", () => {
  describe("parseOriginSafe", () => {
    it("returns origin parts for a valid URL", () => {
      const parts = parseOriginSafe("https://example.com:8080/path?q=1");
      expect(parts).toEqual({
        origin: "https://example.com:8080",
        hostname: "example.com",
        protocol: "https:",
        port: "8080",
      });
    });
    it("returns null for an invalid URL", () => {
      expect(parseOriginSafe("not a url")).toBeNull();
      expect(parseOriginSafe("")).toBeNull();
    });
  });

  describe("isSameOrigin", () => {
    const base = new URL("https://example.com/");
    it("returns true for same scheme + host + port", () => {
      expect(isSameOrigin("https://example.com/foo", base)).toBe(true);
    });
    it("returns false for different host", () => {
      expect(isSameOrigin("https://other.com/foo", base)).toBe(false);
    });
    it("returns false for different scheme", () => {
      expect(isSameOrigin("http://example.com/foo", base)).toBe(false);
    });
    it("returns false for different port", () => {
      expect(isSameOrigin("https://example.com:8080/foo", base)).toBe(false);
    });
    it("returns false for invalid URL", () => {
      expect(isSameOrigin("not-a-url", base)).toBe(false);
    });
  });

  describe("isCrossOrigin", () => {
    const base = new URL("https://example.com/");
    it("inverts isSameOrigin", () => {
      expect(isCrossOrigin("https://other.com/", base)).toBe(true);
      expect(isCrossOrigin("https://example.com/x", base)).toBe(false);
    });
  });

  describe("compareOrigins", () => {
    it("flags two equal origins as same", () => {
      const r = compareOrigins("https://a.com/x", "https://a.com/y");
      expect(r.isSameOrigin).toBe(true);
      expect(r.aOrigin).toBe("https://a.com");
      expect(r.bOrigin).toBe("https://a.com");
    });
    it("flags two different origins as different", () => {
      const r = compareOrigins("https://a.com/", "https://b.com/");
      expect(r.isSameOrigin).toBe(false);
    });
    it("flags subdomain difference as cross-origin (matches browser semantics)", () => {
      const r = compareOrigins("https://web.scheduler.zeroechelon.com/", "https://api.scheduler.zeroechelon.com/");
      expect(r.isSameOrigin).toBe(false);
    });
    it("returns isSameOrigin=false on either parse failure", () => {
      const r = compareOrigins("not-a-url", "https://b.com/");
      expect(r.isSameOrigin).toBe(false);
      expect(r.aOrigin).toBeNull();
      expect(r.bOrigin).toBe("https://b.com");
    });
  });

  describe("deriveServerOrigin", () => {
    it("returns origin for a valid absolute URL in spec.servers[0]", () => {
      expect(deriveServerOrigin({ servers: [{ url: "https://api.example.com/v1" }] })).toBe("https://api.example.com");
    });
    it("returns the raw URL for a relative server URL", () => {
      expect(deriveServerOrigin({ servers: [{ url: "/v1" }] })).toBe("/v1");
    });
    it("returns undefined when servers[] is missing", () => {
      expect(deriveServerOrigin({})).toBeUndefined();
    });
    it("returns undefined when servers[] is empty", () => {
      expect(deriveServerOrigin({ servers: [] })).toBeUndefined();
    });
  });
});
