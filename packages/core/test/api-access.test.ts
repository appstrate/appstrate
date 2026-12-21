// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  apiAccessSchema,
  apiMethodAllowed,
  apiOverrideHeader,
  apiUrlNamesMethod,
  narrowApiCallSchema,
  apiUploadProtocolsAllowed,
  apiUrlAllowed,
  describeApiAccess,
  readApiAccess,
} from "../src/api-access.ts";

const META = "dev.appstrate/api";
const config = (value: unknown) => ({ _meta: { [META]: value } });

describe("apiAccessSchema", () => {
  it("accepts methods, uris or both", () => {
    for (const value of [
      { methods: ["GET", "HEAD"] },
      { uris: ["https://api.test/me/**"] },
      { methods: ["GET"], uris: ["https://api.test/**"] },
    ]) {
      expect(apiAccessSchema.safeParse(value).success).toBe(true);
    }
  });

  it.each([
    {},
    { methods: [] },
    { uris: [] },
    { methods: ["get"] },
    { methods: ["OPTIONS"] },
    { methods: ["GET", "GET"] },
    { uris: ["https://api.test/a", "https://api.test/a"] },
    { uris: ["/me/messages"] },
    { uris: ["https://api test/**"] },
    { uris: ["https://api.test/a?b=1"] },
    { uris: ["https://api.test/a#b"] },
    { uris: ["https://{$credential.host}/a"] },
    { methods: ["GET"], extra: true },
  ])("refuses %j", (value) => {
    expect(apiAccessSchema.safeParse(value).success).toBe(false);
  });
});

describe("readApiAccess", () => {
  it("reads no limit where none is set", () => {
    for (const entry of [
      undefined,
      {},
      { tools: ["api_call"] },
      { _meta: { other: 1 } },
      { _meta: 1 },
    ]) {
      expect(readApiAccess(entry)).toBeUndefined();
    }
  });

  it("reads an unreadable value as a limit that allows nothing", () => {
    for (const entry of [config(null), config("GET"), config({ method: ["GET"] })]) {
      const access = readApiAccess(entry)!;
      expect(access).toEqual({ methods: [], uris: [] });
      expect(apiMethodAllowed(access, "GET")).toBe(false);
      expect(apiUrlAllowed(access, "https://api.test/")).toBe(false);
      expect(describeApiAccess(access)).toContain("allows nothing");
    }
  });
});

describe("the judges", () => {
  it("compares the method upper-cased", () => {
    expect(apiMethodAllowed({ methods: ["GET"] }, "get")).toBe(true);
    expect(apiMethodAllowed({ methods: ["GET"] }, "Post")).toBe(false);
    expect(apiMethodAllowed({ uris: ["https://api.test/**"] }, "DELETE")).toBe(true);
    expect(apiMethodAllowed(undefined, "DELETE")).toBe(true);
  });

  const uris = ["https://api.test/me/messages", "https://api.test/me/messages/**"];
  it.each([
    ["https://api.test/me/messages", true],
    ["https://api.test/me/messages?$top=5#x", true],
    ["https://API.test:443/me/messages/1", true],
    ["https://api.test/me/drafts", false],
    ["https://api.test/me/drafts?u=https://api.test/me/messages/", false],
    ["https://api.test/me/messages/../drafts", false],
    ["https://api.test/me/messages/%2e%2e/drafts", false],
    ["https://api.test/me/messages/..%2Fdrafts", false],
    ["https://api.test/me/messages/a%2F..%2F..%2Fdrafts", false],
    ["https://api.test/me/messages/a%5C..%5Cdrafts", false],
    ["https://api.test/me/messages/a..b", true],
    ["not a url", false],
  ])("judges %s as %p", (url, allowed) => {
    expect(apiUrlAllowed({ uris }, url)).toBe(allowed);
  });

  it("never satisfies `**` from the query", () => {
    const access = { uris: ["https://api.test/**/messages"] };
    expect(apiUrlAllowed(access, "https://api.test/drafts?x=/messages")).toBe(false);
  });

  it("names what is allowed", () => {
    expect(describeApiAccess({ methods: ["GET", "HEAD"] })).toBe("allows GET, HEAD only");
    expect(describeApiAccess({ uris: ["https://api.test/a"] })).toBe(
      "allows only https://api.test/a",
    );
    expect(describeApiAccess({ methods: ["GET"], uris: ["https://api.test/a"] })).toBe(
      "allows GET only, on https://api.test/a",
    );
  });

  it("keeps the upload protocols the methods can serve", () => {
    const all = ["google-resumable", "s3-multipart", "tus", "ms-resumable"];
    expect(apiUploadProtocolsAllowed(undefined, all)).toEqual(all);
    expect(apiUploadProtocolsAllowed({ methods: ["GET"] }, all)).toEqual([]);
    expect(apiUploadProtocolsAllowed({ methods: ["POST", "PATCH"] }, all)).toEqual(["tus"]);
    expect(apiUploadProtocolsAllowed({ methods: ["POST", "PUT"] }, all)).toEqual([
      "google-resumable",
      "s3-multipart",
      "ms-resumable",
    ]);
    expect(apiUploadProtocolsAllowed({ methods: ["PUT", "PATCH"] }, all)).toEqual([]);
  });

  it("reads a `_method` query key as PHP names it", () => {
    for (const query of [
      "_method=D",
      ".method=D",
      "%20_METHOD=D",
      "_method[]=D",
      "_method%00x=D",
    ]) {
      expect(apiUrlNamesMethod(`https://api.test/a?x=1&${query}`)).toBe(true);
    }
    for (const query of ["method=D", "+method=D", "q=_method", "a[_method]=D"]) {
      expect(apiUrlNamesMethod(`https://api.test/a?${query}`)).toBe(false);
    }
    const url = "https://api.test/a?_method=DELETE";
    expect(apiUrlAllowed({ methods: ["GET"] }, url)).toBe(false);
    expect(apiUrlAllowed({ uris: ["https://api.test/a"] }, url)).toBe(true);
    expect(apiUrlAllowed(undefined, url)).toBe(true);
  });

  it("names the header that would step past each axis of the limit", () => {
    const names = ["Accept", "X-Original-URL", "X-HTTP-Method-Override"];
    expect(apiOverrideHeader({ methods: ["GET"] }, names)).toBe("X-HTTP-Method-Override");
    expect(apiOverrideHeader({ uris: ["https://api.test/a"] }, names)).toBe("X-Original-URL");
    expect(apiOverrideHeader({ methods: ["GET"] }, ["X-Rewrite-URL"])).toBeUndefined();
  });

  it("narrows a tool schema's method enum, never to nothing", () => {
    const schema = { properties: { method: { type: "string", enum: ["GET", "POST"] } } };
    expect(narrowApiCallSchema(schema, { methods: ["GET"] }).properties.method.enum).toEqual([
      "GET",
    ]);
    expect(narrowApiCallSchema(schema, { methods: [], uris: [] })).toBe(schema);
    expect(narrowApiCallSchema(schema, undefined)).toBe(schema);
  });
});
