// SPDX-License-Identifier: Apache-2.0

/** Tests for the injection primitive of the platform's credential proxy. */

import { describe, it, expect } from "bun:test";
import { applyHttpDelivery } from "../src/proxy-primitives.ts";
import {
  buildProxyCredentialsPayload,
  type HttpDeliveryPlan,
} from "../src/integration-credentials.ts";
import { InvalidHeaderValueError } from "@appstrate/afps-shared/delivery-http";

const plan = (overrides: Partial<HttpDeliveryPlan> = {}): HttpDeliveryPlan => ({
  in: "header",
  name: "Authorization",
  prefix: "Bearer ",
  value: "server",
  allowServerOverride: false,
  ...overrides,
});

describe("buildProxyCredentialsPayload", () => {
  it("carries the stored fields as they are, and the plan beside them", () => {
    const fields = { username: "u", password: "p" };
    const payload = buildProxyCredentialsPayload({
      fields,
      plan: plan({ prefix: "Basic ", value: "dTpw" }),
      authorizedUris: ["https://api.example.com/**"],
    });
    expect(payload).toEqual({
      credentials: fields,
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: false,
      delivery: plan({ prefix: "Basic ", value: "dTpw" }),
    });
  });
});

describe("applyHttpDelivery", () => {
  const request = (headers: Headers, url = "https://api.example.com/v1") => ({ url, headers });

  it("adds the prefixed credential when the caller wrote none", () => {
    const headers = new Headers();
    expect(applyHttpDelivery(request(headers), plan())).toEqual({
      kind: "inject",
      in: "header",
      name: "Authorization",
      value: "Bearer server",
    });
    expect(headers.get("authorization")).toBe("Bearer server");
  });

  it("keeps a composite Authorization prefix literal", () => {
    const headers = new Headers();
    applyHttpDelivery(request(headers), plan({ prefix: "Token token=" }));
    expect(headers.get("authorization")).toBe("Token token=server");
  });

  it("injects nothing without a plan, or with an empty value", () => {
    for (const nothing of [null, plan({ value: "" })]) {
      const headers = new Headers();
      expect(applyHttpDelivery(request(headers), nothing)).toEqual({ kind: "none" });
      expect([...headers]).toEqual([]);
    }
  });

  it("replaces a case-insensitive caller header by default", () => {
    const headers = new Headers({ authorization: "Bearer caller" });
    applyHttpDelivery(request(headers), plan());
    expect(headers.get("authorization")).toBe("Bearer server");
  });

  it("respects a case-insensitive caller override when explicitly allowed", () => {
    const headers = new Headers({ authorization: "Bearer caller" });
    const decision = applyHttpDelivery(request(headers), plan({ allowServerOverride: true }));
    expect(headers.get("authorization")).toBe("Bearer caller");
    expect(decision).toEqual({ kind: "caller_override", in: "header", name: "Authorization" });
  });

  it("identifies an allowed caller override when the platform value is empty", () => {
    const headers = new Headers({ "x-api-key": "caller" });
    const decision = applyHttpDelivery(
      request(headers),
      plan({ name: "X-Api-Key", prefix: "", value: "", allowServerOverride: true }),
    );
    expect(headers.get("x-api-key")).toBe("caller");
    expect(decision).toEqual({ kind: "caller_override", in: "header", name: "X-Api-Key" });
  });

  // Bun's `Headers` TypeError quotes the value: the injector refuses before it can be raised.
  it("throws an error naming the header, never a value that is no HTTP field value", () => {
    const secret = "SECRETKEY";
    for (const value of [`${secret}\r\nX-Evil: 1`, `${secret}\u20ac`, `${secret}\u0000`]) {
      let caught: unknown;
      try {
        applyHttpDelivery(request(new Headers()), plan({ value }));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(InvalidHeaderValueError);
      expect((caught as Error).message).not.toContain(secret);
    }
  });

  it("decides a query credential without writing it, whatever its characters", () => {
    const headers = new Headers({ key: "kept" });
    const query = plan({ in: "query", name: "key", prefix: "", value: "a\nb" });
    expect(applyHttpDelivery(request(headers), query)).toEqual({
      kind: "inject",
      in: "query",
      name: "key",
      value: "a\nb",
    });
    expect([...headers]).toEqual([["key", "kept"]]);
  });

  it("reads an allowed caller override of a query credential from the URL", () => {
    const query = plan({ in: "query", name: "key", allowServerOverride: true });
    expect(
      applyHttpDelivery(request(new Headers(), "https://api.example.com/v1?key=mine"), query),
    ).toEqual({ kind: "caller_override", in: "query", name: "key" });
  });
});
