// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { describe, it, expect } from "bun:test";
import {
  assertHttpFieldValue,
  injectsHttpCredential,
  InvalidHeaderValueError,
  isBareAuthSchemePrefix,
  isHttpFieldValue,
  maskQueryCredential,
  projectHttpDeliveryConfig,
  overridesQueryParameter,
  QUERY_CREDENTIAL_PLACEHOLDER,
  UnencodableParameterError,
  assertEncodableParameter,
  withoutQueryCredential,
  withQueryParameter,
} from "../src/delivery-http.ts";

describe("projectHttpDeliveryConfig", () => {
  it("returns undefined for an absent block", () => {
    expect(projectHttpDeliveryConfig(undefined)).toBeUndefined();
  });

  it("carries the value template verbatim", () => {
    const cfg = projectHttpDeliveryConfig({
      in: "header",
      name: "Authorization",
      prefix: "Bearer ",
      value: "{$credential.token_type} {$credential.access_token}",
    });
    expect(cfg).toEqual({
      in: "header",
      name: "Authorization",
      prefix: "Bearer ",
      valueFrom: { template: "{$credential.token_type} {$credential.access_token}" },
    });
  });

  it("carries base64 encoding with the template", () => {
    const cfg = projectHttpDeliveryConfig({
      name: "Authorization",
      value: "{$credential.user}:{$credential.pass}",
      encoding: "base64",
    });
    expect(cfg).toEqual({
      valueFrom: { template: "{$credential.user}:{$credential.pass}", encoding: "base64" },
      name: "Authorization",
    });
  });

  it("carries allow_server_override → allowServerOverride", () => {
    const cfg = projectHttpDeliveryConfig({ name: "X", allow_server_override: true });
    expect(cfg).toEqual({ name: "X", allowServerOverride: true });
  });
});

// The one grammar behind both bare-prefix gates — the integration manifest
// validator (install time) and the portable runtime's local creds file (load
// time). Each gate pins its own message; this pins what they agree on.
describe("isBareAuthSchemePrefix", () => {
  it("is true for a prefix that is nothing but a scheme, in credentials position", () => {
    for (const header of ["Authorization", "authorization", "Proxy-Authorization"]) {
      expect(isBareAuthSchemePrefix(header, "Bearer")).toBe(true);
    }
    expect(isBareAuthSchemePrefix("Authorization", "Zoho-oauthtoken")).toBe(true);
  });

  it("is false for a prefix carrying its own separator, and for no prefix at all", () => {
    for (const prefix of ["Bearer ", "Basic ", "Token token=", ""]) {
      expect(isBareAuthSchemePrefix("Authorization", prefix)).toBe(false);
    }
  });

  it("is false outside credentials position — there a bare token is an ordinary literal", () => {
    expect(isBareAuthSchemePrefix("Cookie", "session")).toBe(false);
    expect(isBareAuthSchemePrefix("X-Api-Key", "Token")).toBe(false);
  });
});

describe("injectsHttpCredential", () => {
  it("follows the auth type's default header when no delivery.http names one", () => {
    for (const type of ["oauth2", "api_key", "basic"]) {
      expect(injectsHttpCredential(type, undefined)).toBe(true);
      expect(injectsHttpCredential(type, { prefix: "Token " })).toBe(true);
    }
    expect(injectsHttpCredential("custom", undefined)).toBe(false);
    expect(injectsHttpCredential("mtls", undefined)).toBe(false);
  });

  it("follows an explicit delivery.http name, an empty one included", () => {
    expect(injectsHttpCredential("custom", { name: "X-Token" })).toBe(true);
    expect(injectsHttpCredential("api_key", { name: "" })).toBe(false);
  });

  it("follows the declared parameter name in the query, never a default header's", () => {
    expect(injectsHttpCredential("api_key", { in: "query", name: "key" })).toBe(true);
    expect(injectsHttpCredential("custom", { in: "query", name: "key" })).toBe(true);
    expect(injectsHttpCredential("api_key", { in: "query" })).toBe(false);
  });
});

describe("isHttpFieldValue", () => {
  it("accepts HTAB, SP, VCHAR and obs-text", () => {
    for (const v of ["", "Bearer abc.DEF-123", "a\tb c", "caf\u00e9", "\u00ff"]) {
      expect(isHttpFieldValue(v)).toBe(true);
    }
  });

  it("refuses CR, LF, NUL, every other control, DEL and anything above U+00FF", () => {
    for (const v of [
      "k\r\nX: y",
      "k\n",
      "k\u0000",
      "k\u0001",
      "k\u001f",
      "k\u007f",
      "k\u20ac",
      "k\u{1F600}",
    ]) {
      expect(isHttpFieldValue(v)).toBe(false);
    }
  });

  // Every value the runtime's `Headers` refuses, it refuses too: none reaches the TypeError.
  it("is at least as strict as Bun's Headers", () => {
    for (let c = 0; c <= 0x100; c++) {
      const value = `a${String.fromCharCode(c)}b`;
      let headersAccept = true;
      try {
        new Headers().set("x", value);
      } catch {
        headersAccept = false;
      }
      if (!headersAccept) expect(isHttpFieldValue(value)).toBe(false);
    }
  });
});

describe("assertHttpFieldValue", () => {
  it("throws an error naming the header, never the value", () => {
    const secret = "SECRETVALUE\r\nX-Evil: 1";
    let caught: unknown;
    try {
      assertHttpFieldValue("X-Api-Key", secret);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InvalidHeaderValueError);
    expect((caught as InvalidHeaderValueError).header).toBe("X-Api-Key");
    expect((caught as Error).message).toContain("X-Api-Key");
    expect((caught as Error).message).not.toContain("SECRETVALUE");
  });

  it("returns for a valid value", () => {
    expect(() => assertHttpFieldValue("Authorization", "Bearer tok")).not.toThrow();
  });
});

describe("overridesQueryParameter", () => {
  it("finds a decoded name, the fragment left out", () => {
    const url = "https://h/p?a=1&api%5Fkey=2&a+b=3&c&&=4#x?y=1";
    for (const name of ["a", "api_key", "a b", "c"]) {
      expect(overridesQueryParameter(url, name)).toBe(true);
    }
    for (const name of ["y", "A", "b"]) expect(overridesQueryParameter(url, name)).toBe(false);
  });

  it("takes the placeholder for no value of the caller's, whatever else it wrote", () => {
    const masked = `https://h/p?key=${QUERY_CREDENTIAL_PLACEHOLDER}`;
    expect(overridesQueryParameter(masked, "key")).toBe(false);
    expect(overridesQueryParameter(`${masked}&key=mine`, "key")).toBe(true);
    expect(overridesQueryParameter(`${masked}2`, "key")).toBe(true);
  });
});

describe("withQueryParameter", () => {
  const cases: Array<[label: string, url: string, value: string, expected: string]> = [
    ["no query", "https://h/p", "v", "https://h/p?key=v"],
    ["an empty query", "https://h/p?", "v", "https://h/p?key=v"],
    ["a fragment", "https://h/p?a=1#f?key=1", "v", "https://h/p?a=1&key=v#f?key=1"],
    ["a fragment and no query", "https://h/p#f", "v", "https://h/p?key=v#f"],
    [
      "bytes no serializer would keep",
      "https://h/p?q=a+b%20c&%7e=~&x=%zz&&flag&d=1:2/3",
      "v",
      "https://h/p?q=a+b%20c&%7e=~&x=%zz&&flag&d=1:2/3&key=v",
    ],
    ["duplicates", "https://h/p?key=1&a=2&key=3&key", "v", "https://h/p?a=2&key=v"],
    ["an encoded spelling", "https://h/p?%6Bey=1&a=2&ke%79=3", "v", "https://h/p?a=2&key=v"],
    ["another case", "https://h/p?KEY=1", "v", "https://h/p?KEY=1&key=v"],
    ["a name after a stray ?", "https://h/p??key=1", "v", "https://h/p??key=1&key=v"],
    ["an empty value", "https://h/p?key=1", "", "https://h/p?key="],
    [
      "reserved characters",
      "https://h/p",
      "a b+c&d=e#f%",
      "https://h/p?key=a%20b%2Bc%26d%3De%23f%25",
    ],
    ["unicode", "https://h/p", "é😀", "https://h/p?key=%C3%A9%F0%9F%98%80"],
  ];
  it.each(cases)("writes the pair over %s", (_label, url, value, expected) => {
    expect(withQueryParameter(url, "key", value)).toBe(expected);
  });

  it("encodes the name", () => {
    expect(withQueryParameter("https://h/p?filter%5Bk%5D=1&a=1", "filter[k]", "v")).toBe(
      "https://h/p?a=1&filter%5Bk%5D=v",
    );
  });
});

describe("withoutQueryCredential", () => {
  const credential = { name: "key", value: "s+1 é" };
  it("removes the pair however it is encoded, and nothing else", () => {
    expect(
      withoutQueryCredential(
        "https://h/p?a=+1&key=s%2B1%20%C3%A9&k%65y=s%2b1+%c3%a9&b#f",
        credential,
      ),
    ).toBe("https://h/p?a=+1&b#f");
  });

  it("leaves no dangling ?", () => {
    expect(withoutQueryCredential("https://h/p?key=s%2B1%20%C3%A9", credential)).toBe(
      "https://h/p",
    );
  });

  it("keeps the same name with another value, and the same value under another name", () => {
    const url = "https://h/p?key=other&page=s%2B1%20%C3%A9";
    expect(withoutQueryCredential(url, credential)).toBe(url);
  });
});

describe("maskQueryCredential", () => {
  const credential = { name: "api_key", value: "s/3 c+é&t" };
  const pair = `api_key=${encodeURIComponent(credential.value)}`;

  it("masks the pair raw, encoded, and encoded once or twice more as a whole", () => {
    const once = encodeURIComponent(pair);
    const texts = [`api_key=${credential.value}`, pair, once, encodeURIComponent(once)];
    for (const text of texts) {
      const masked = maskQueryCredential(`https://h/p?next=x&${text}&z=1`, credential);
      expect(masked).toContain("REDACTED&z=1");
      expect(masked).toStartWith("https://h/p?next=x&api_key");
      expect(masked).not.toContain("t&z");
    }
    expect(maskQueryCredential(`https://h/cb?next=%2Fp%3F${once}`, credential)).toBe(
      "https://h/cb?next=%2Fp%3Fapi_key%3DREDACTED",
    );
  });

  it("masks other spellings of the same pair: hex case, + for a space, unencoded sub-delims", () => {
    for (const spelling of [
      "s%2f3+c%2b%c3%a9%26t",
      "s/3%20c%2B%C3%A9%26t",
      "s/3 c+\u00c3\u00a9&t",
    ]) {
      expect(maskQueryCredential(`/p?api%5fkey=${spelling}`, credential)).toBe(
        "/p?api%5fkey=REDACTED",
      );
    }
  });

  it("masks every occurrence of a Link header, its other parameters kept", () => {
    const link = `<https://h/p?${pair}&page=2>; rel="next", <https://h/p?page=9&${pair}>; rel="last"`;
    expect(maskQueryCredential(link, credential)).toBe(
      '<https://h/p?api_key=REDACTED&page=2>; rel="next", <https://h/p?page=9&api_key=REDACTED>; rel="last"',
    );
  });

  it("masks the name in any case, the value in its own alone", () => {
    const secret = { name: "api_key", value: "Ab1" };
    expect(maskQueryCredential("/p?API_KEY=Ab1&Api%5fKey=Ab1&%41pi_key=Ab1", secret)).toBe(
      "/p?API_KEY=REDACTED&Api%5fKey=REDACTED&%41pi_key=REDACTED",
    );
    expect(maskQueryCredential("/p?api_key=ab1", secret)).toBe("/p?api_key=ab1");
  });

  it("masks a pair after a JSON-escaped ampersand", () => {
    const secret = { name: "key", value: "Ab1" };
    expect(maskQueryCredential(String.raw`{"u":"/p?a=1\u0026key=Ab1"}`, secret)).toBe(
      String.raw`{"u":"/p?a=1\u0026key=REDACTED"}`,
    );
  });

  it("matches the pair, never the value or a longer name alone", () => {
    const text = "https://h/p/1?page=1&monkey=1&x-key=1";
    expect(maskQueryCredential(text, { name: "key", value: "1" })).toBe(text);
  });
});

describe("assertEncodableParameter", () => {
  it("refuses a lone surrogate, naming the parameter and never the value", () => {
    let caught: unknown;
    try {
      assertEncodableParameter("key", "SECRET\ud800");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UnencodableParameterError);
    expect((caught as Error).message).toBe('Query parameter "key" cannot be percent-encoded');
    expect(() => assertEncodableParameter("k\ud800", "v")).toThrow(UnencodableParameterError);
    expect(() => assertEncodableParameter("key", "\r\n\u0000 €😀")).not.toThrow();
  });
});
