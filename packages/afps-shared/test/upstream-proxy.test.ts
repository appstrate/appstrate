// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { parseUpstreamProxyUrl, upstreamProxyAddress } from "../src/upstream-proxy.ts";

const basic = (userPass: string) => `Basic ${Buffer.from(userPass, "utf8").toString("base64")}`;

describe("parseUpstreamProxyUrl — no proxy", () => {
  it.each([[undefined], [""], ["   "], ["\t\n"]])("%j means no upstream proxy", (raw) => {
    expect(parseUpstreamProxyUrl(raw)).toEqual({ ok: true, proxy: null });
  });
});

describe("parseUpstreamProxyUrl — accepted", () => {
  it("parses a bare http proxy", () => {
    expect(parseUpstreamProxyUrl("http://proxy.internal:3128")).toEqual({
      ok: true,
      proxy: {
        host: "proxy.internal",
        port: 3128,
        origin: "http://proxy.internal:3128",
        authorization: null,
      },
    });
  });

  it("defaults the port to 80 and accepts a trailing slash", () => {
    expect(parseUpstreamProxyUrl("http://proxy.internal/")).toEqual({
      ok: true,
      proxy: {
        host: "proxy.internal",
        port: 80,
        origin: "http://proxy.internal",
        authorization: null,
      },
    });
  });

  it("trims surrounding whitespace", () => {
    const parsed = parseUpstreamProxyUrl("  http://10.0.0.5:8080 \n");
    expect(parsed.ok && parsed.proxy?.host).toBe("10.0.0.5");
  });

  it("builds Basic credentials from the userinfo", () => {
    const parsed = parseUpstreamProxyUrl("http://alice:s3cret@proxy.internal:3128");
    expect(parsed).toEqual({
      ok: true,
      proxy: {
        host: "proxy.internal",
        port: 3128,
        origin: "http://proxy.internal:3128",
        authorization: basic("alice:s3cret"),
      },
    });
  });

  it("percent-decodes the credentials before encoding them", () => {
    const parsed = parseUpstreamProxyUrl("http://us%40er:p%3Ass%2Fw%C3%A9@proxy.internal:3128");
    expect(parsed.ok && parsed.proxy?.authorization).toBe(basic("us@er:p:ss/wé"));
  });

  it("accepts a password-only userinfo", () => {
    const parsed = parseUpstreamProxyUrl("http://:token@proxy.internal:3128");
    expect(parsed.ok && parsed.proxy?.authorization).toBe(basic(":token"));
  });

  it("unbrackets an IPv6 literal for the socket, keeps it in the origin", () => {
    expect(parseUpstreamProxyUrl("http://[::1]:3128")).toEqual({
      ok: true,
      proxy: { host: "::1", port: 3128, origin: "http://[::1]:3128", authorization: null },
    });
  });
});

describe("parseUpstreamProxyUrl — refused, never quoting the value", () => {
  const SECRET = "hunter2";
  it.each([
    ["not a url", `proxy.internal:${SECRET}`, "must use the http:// scheme"],
    ["garbage", `::${SECRET}::`, "is not a valid URL"],
    ["https", `https://u:${SECRET}@proxy.internal:443`, "must use the http:// scheme"],
    ["socks5", `socks5://u:${SECRET}@proxy.internal:1080`, "must use the http:// scheme"],
    ["socks5h", `socks5h://u:${SECRET}@proxy.internal:1080`, "must use the http:// scheme"],
    ["no host", `http://u:${SECRET}@:3128`, "is not a valid URL"],
    ["empty authority", "http://", "is not a valid URL"],
    ["port 0", `http://u:${SECRET}@proxy.internal:0`, "port must be between 1 and 65535"],
    [
      "port 0, zero-padded",
      `http://u:${SECRET}@proxy.internal:000`,
      "port must be between 1 and 65535",
    ],
    ["a path", `http://u:${SECRET}@proxy.internal:3128/path`, "must not carry a path"],
    ["a query", `http://u:${SECRET}@proxy.internal:3128/?x=1`, "must not carry a query"],
    ["a fragment", `http://u:${SECRET}@proxy.internal:3128#frag`, "must not carry a fragment"],
    ["bad percent-encoding", `http://u:%E0%A4%A@proxy.internal:3128`, "not valid percent-encoding"],
    ["a colon in the user", `http://a%3Ab:${SECRET}@proxy.internal:3128`, "must not contain ':'"],
  ])("%s", (_label, raw, reason) => {
    const parsed = parseUpstreamProxyUrl(raw);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain(reason);
    expect(parsed.reason).not.toContain(SECRET);
    expect(parsed.reason).not.toContain("proxy.internal");
  });
});

describe("upstreamProxyAddress", () => {
  it.each([
    ["http://u:p@proxy.internal", "proxy.internal:80"],
    ["http://[::1]:3128", "[::1]:3128"],
    ["http://127.0.0.1:8080", "127.0.0.1:8080"],
  ])("%s -> %s, no credentials", (raw, address) => {
    const parsed = parseUpstreamProxyUrl(raw);
    if (!parsed.ok || !parsed.proxy) throw new Error("must parse");
    expect(upstreamProxyAddress(parsed.proxy)).toBe(address);
  });
});
