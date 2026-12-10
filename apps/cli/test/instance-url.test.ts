// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for `lib/instance-url.ts` — HTTPS gate for CLI bearer-token
 * traffic. The module refuses `http://` against a non-loopback host
 * unless `APPSTRATE_INSECURE=1` is set; tests exercise both the allow
 * list and the opt-in bypass.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  normalizeInstance,
  stripTrailingSlash,
  isInsecureOptIn,
  InsecureInstanceError,
  assertSafeVerificationUrl,
  allLoopback,
  instanceFetch,
} from "../src/lib/instance-url.ts";

const originalEnv = process.env.APPSTRATE_INSECURE;

beforeEach(() => {
  delete process.env.APPSTRATE_INSECURE;
});

afterEach(() => {
  if (originalEnv === undefined) delete process.env.APPSTRATE_INSECURE;
  else process.env.APPSTRATE_INSECURE = originalEnv;
});

describe("stripTrailingSlash", () => {
  it("removes a single trailing slash", () => {
    expect(stripTrailingSlash("https://a.com/")).toBe("https://a.com");
  });
  it("leaves an unslashed URL untouched", () => {
    expect(stripTrailingSlash("https://a.com")).toBe("https://a.com");
  });
});

describe("isInsecureOptIn", () => {
  it("is false when the env var is unset", () => {
    expect(isInsecureOptIn()).toBe(false);
  });
  it("accepts '1' and 'true'", () => {
    process.env.APPSTRATE_INSECURE = "1";
    expect(isInsecureOptIn()).toBe(true);
    process.env.APPSTRATE_INSECURE = "true";
    expect(isInsecureOptIn()).toBe(true);
  });
  it("rejects any other truthy value", () => {
    process.env.APPSTRATE_INSECURE = "yes";
    expect(isInsecureOptIn()).toBe(false);
  });
});

describe("normalizeInstance", () => {
  describe("always allowed", () => {
    it("accepts https for any host", () => {
      expect(normalizeInstance("https://appstrate.example.com")).toBe(
        "https://appstrate.example.com",
      );
    });
    it("accepts http://localhost", () => {
      expect(normalizeInstance("http://localhost:3000")).toBe("http://localhost:3000");
    });
    it("accepts http://<name>.localhost (RFC 6761 loopback)", () => {
      expect(normalizeInstance("http://c1.localhost:3201")).toBe("http://c1.localhost:3201");
      expect(normalizeInstance("http://A.B.LocalHost:3201")).toBe("http://A.B.LocalHost:3201");
      expect(normalizeInstance("http://c1.localhost.:3201")).toBe("http://c1.localhost.:3201");
    });
    it("accepts http://127.0.0.1", () => {
      expect(normalizeInstance("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    });
    it("accepts http://[::1]", () => {
      expect(normalizeInstance("http://[::1]:3000")).toBe("http://[::1]:3000");
    });
    it("trims trailing whitespace + slash", () => {
      expect(normalizeInstance("  https://a.com/  ")).toBe("https://a.com");
    });
  });

  describe("refused by default", () => {
    it("throws InsecureInstanceError on http://non-loopback", () => {
      expect(() => normalizeInstance("http://appstrate.example.com")).toThrow(
        InsecureInstanceError,
      );
    });
    it("throws on http://10.0.0.5 (private LAN — still network)", () => {
      expect(() => normalizeInstance("http://10.0.0.5:3000")).toThrow(InsecureInstanceError);
    });
    it("throws on http://192.168.1.10", () => {
      expect(() => normalizeInstance("http://192.168.1.10")).toThrow(InsecureInstanceError);
    });
    it("throws on hosts that only contain localhost as a label", () => {
      expect(() => normalizeInstance("http://localhost.example.com")).toThrow(
        InsecureInstanceError,
      );
      expect(() => normalizeInstance("http://evillocalhost")).toThrow(InsecureInstanceError);
    });
  });

  describe("with APPSTRATE_INSECURE=1", () => {
    beforeEach(() => {
      process.env.APPSTRATE_INSECURE = "1";
    });
    it("allows http://non-loopback", () => {
      expect(normalizeInstance("http://appstrate.example.com")).toBe(
        "http://appstrate.example.com",
      );
    });
    it("still refuses unsupported schemes", () => {
      expect(() => normalizeInstance("file:///etc/passwd")).toThrow();
      expect(() => normalizeInstance("ws://a.com")).toThrow();
    });
  });

  describe("validation", () => {
    it("throws on empty input", () => {
      expect(() => normalizeInstance("")).toThrow();
      expect(() => normalizeInstance("   ")).toThrow();
    });
    it("throws on malformed URLs", () => {
      expect(() => normalizeInstance("not a url")).toThrow();
      expect(() => normalizeInstance("://missing-scheme")).toThrow();
    });
    it("throws on non-http(s) schemes even via loopback", () => {
      expect(() => normalizeInstance("ftp://localhost")).toThrow();
    });
  });
});

describe("assertSafeVerificationUrl", () => {
  it("accepts an http:// verification URL on a *.localhost instance", () => {
    expect(
      assertSafeVerificationUrl(
        "http://c1.localhost:3201/activate?user_code=ABCD",
        "http://c1.localhost:3201",
      ).pathname,
    ).toBe("/activate");
  });
});

describe("a *.localhost name is loopback only if it resolves there", () => {
  it("requires every resolved address to be loopback", () => {
    expect(allLoopback([{ address: "127.0.0.1" }, { address: "::1" }])).toBe(true);
    expect(allLoopback([])).toBe(false);
    expect(allLoopback([{ address: "127.0.0.1" }, { address: "203.0.113.7" }])).toBe(false);
    expect(allLoopback([{ address: "127.0.0.2" }])).toBe(false);
  });

  it("sends a request to a name the resolver maps to loopback", async () => {
    delete process.env.APPSTRATE_INSECURE;
    // Port 1 is closed: the connection fails, the policy does not refuse.
    const failure = await instanceFetch("http://c1.localhost:1/").catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(InsecureInstanceError);
  });
});
