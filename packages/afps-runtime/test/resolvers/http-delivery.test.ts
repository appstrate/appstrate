// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the canonical `delivery.http` resolver. All test inputs are
 * pure data; no DB or network involved. (Previously lived in
 * `@appstrate/connect`'s integration-credentials test, against the connect
 * re-export — moved here to the single source of truth.)
 */

import { describe, it, expect } from "bun:test";
import { InvalidHeaderValueError } from "@appstrate/afps-shared/delivery-http";
import {
  applyHttpDelivery,
  planHttpDeliveryInjection,
  resolveHttpDelivery,
  type HttpDeliveryPlan,
} from "../../src/resolvers/http-delivery.ts";

const plan = (overrides: Partial<HttpDeliveryPlan> = {}): HttpDeliveryPlan => ({
  in: "header",
  name: "Authorization",
  prefix: "Bearer ",
  value: "secret",
  allowServerOverride: false,
  ...overrides,
});

describe("resolveHttpDelivery — defaults per auth type", () => {
  it("oauth2 → Authorization: Bearer <accessToken>", () => {
    const plan = resolveHttpDelivery("oauth2", { access_token: "tok" }, {});
    expect(plan).toEqual({
      in: "header",
      name: "Authorization",
      prefix: "Bearer ",
      value: "tok",
      allowServerOverride: false,
    });
  });

  it("api_key → X-Api-Key: <apiKey>", () => {
    const plan = resolveHttpDelivery("api_key", { api_key: "k" }, {});
    expect(plan).toEqual({
      in: "header",
      name: "X-Api-Key",
      prefix: "",
      value: "k",
      allowServerOverride: false,
    });
  });

  it("basic → Authorization: Basic <base64(user:pass)>", () => {
    const plan = resolveHttpDelivery("basic", { username: "u", password: "p" }, {});
    expect(plan!.name).toBe("Authorization");
    expect(plan!.prefix).toBe("Basic ");
    expect(plan!.value).toBe(Buffer.from("u:p", "utf8").toString("base64"));
  });

  it("custom with no http config → null (proxy injects nothing)", () => {
    const plan = resolveHttpDelivery("custom", {}, {});
    expect(plan).toBeNull();
  });
});

describe("resolveHttpDelivery — in the query", () => {
  it("takes the type's value template, never its header's name or prefix", () => {
    expect(resolveHttpDelivery("api_key", { api_key: "k" }, { in: "query", name: "key" })).toEqual({
      in: "query",
      name: "key",
      prefix: "",
      value: "k",
      allowServerOverride: false,
    });
    expect(
      resolveHttpDelivery("oauth2", { access_token: "t" }, { in: "query", name: "k" })!.prefix,
    ).toBe("");
    expect(resolveHttpDelivery("api_key", { api_key: "k" }, { in: "query" })).toBeNull();
  });
});

describe("resolveHttpDelivery — explicit overrides", () => {
  it("respects explicit name / prefix / valueFrom", () => {
    const plan = resolveHttpDelivery(
      "oauth2",
      { access_token: "tok" },
      {
        in: "header",
        name: "X-Token",
        prefix: "Token ",
        valueFrom: { template: "{$credential.access_token}" },
      },
    );
    expect(plan).toEqual({
      in: "header",
      name: "X-Token",
      prefix: "Token ",
      value: "tok",
      allowServerOverride: false,
    });
  });

  it("renders a {$credential.<field>} template valueFrom with base64 encoding", () => {
    const plan = resolveHttpDelivery(
      "api_key",
      { email: "pierre@example.com", api_token: "abc123" },
      {
        valueFrom: {
          template: "{$credential.email}/token:{$credential.api_token}",
          encoding: "base64",
        },
      },
    );
    expect(plan!.value).toBe(
      Buffer.from("pierre@example.com/token:abc123", "utf8").toString("base64"),
    );
  });

  it("template with missing placeholder renders empty for that ref (not the literal)", () => {
    const plan = resolveHttpDelivery(
      "api_key",
      { email: "pierre@example.com" },
      { valueFrom: { template: "{$credential.email}/{$credential.api_token}" } },
    );
    expect(plan!.value).toBe("pierre@example.com/");
  });

  it("refuses a {$…} expression it cannot render instead of sending it upstream", () => {
    expect(() =>
      resolveHttpDelivery(
        "custom",
        { token: "t" },
        { in: "header", name: "Authorization", valueFrom: { template: "Bearer {$outputs.token}" } },
      ),
    ).toThrow("unsupported template expression '{$outputs.token}'");
  });

  it("allowServerOverride flag is reflected in the plan", () => {
    const plan = resolveHttpDelivery(
      "oauth2",
      { access_token: "tok" },
      { allowServerOverride: true },
    );
    expect(plan!.allowServerOverride).toBe(true);
  });
});

describe("planHttpDeliveryInjection", () => {
  const request = (headerNames: string[] = [], query = "") => ({
    url: `https://api.example.com/v1${query}`,
    headerNames,
  });

  it("concatenates a bare auth scheme verbatim — no separator is inserted", () => {
    // The bare form is refused at install time by the integration manifest
    // validator (`@appstrate/core/integration`, §7.6 gate), so this seam has
    // exactly one contract: the prefix is a literal. Pinned so it cannot
    // quietly regrow a separator-guessing branch.
    expect(
      planHttpDeliveryInjection(
        plan({ prefix: "Bearer", value: "bearerXYZ-tokenlive_sk_123" }),
        request(),
      ),
    ).toEqual({
      kind: "inject",
      in: "header",
      name: "Authorization",
      value: "BearerbearerXYZ-tokenlive_sk_123",
    });
  });

  it("keeps canonical, vendor-composite, and custom-header prefixes literal", () => {
    expect(planHttpDeliveryInjection(plan(), request())).toEqual({
      kind: "inject",
      in: "header",
      name: "Authorization",
      value: "Bearer secret",
    });
    expect(planHttpDeliveryInjection(plan({ prefix: "Token token=" }), request())).toEqual({
      kind: "inject",
      in: "header",
      name: "Authorization",
      value: "Token token=secret",
    });
    expect(
      planHttpDeliveryInjection(
        plan({ in: "header", name: "Cookie", prefix: "session=", value: "SESS" }),
        request(),
      ),
    ).toEqual({
      kind: "inject",
      in: "header",
      name: "Cookie",
      value: "session=SESS",
    });
  });

  it("supports arbitrary auth schemes, each carrying its own separator", () => {
    for (const scheme of ["Basic", "Zoho-oauthtoken", "AWS4-HMAC-SHA256"]) {
      expect(planHttpDeliveryInjection(plan({ prefix: `${scheme} ` }), request())).toEqual({
        kind: "inject",
        in: "header",
        name: "Authorization",
        value: `${scheme} secret`,
      });
    }
  });

  it("returns none for an empty header name or credential value", () => {
    expect(planHttpDeliveryInjection(plan({ name: "" }), request())).toEqual({ kind: "none" });
    expect(planHttpDeliveryInjection(plan({ value: "" }), request(["Authorization"]))).toEqual({
      kind: "none",
    });
  });

  it("lets a case-insensitive caller header win only when explicitly allowed", () => {
    expect(
      planHttpDeliveryInjection(plan({ allowServerOverride: true }), request(["authorization"])),
    ).toEqual({ kind: "caller_override", in: "header", name: "Authorization" });
    expect(planHttpDeliveryInjection(plan(), request(["authorization"]))).toEqual({
      kind: "inject",
      in: "header",
      name: "Authorization",
      value: "Bearer secret",
    });
  });

  it("identifies an allowed caller override even when the platform value is empty", () => {
    expect(
      planHttpDeliveryInjection(
        plan({
          in: "header",
          name: "X-Api-Key",
          prefix: "",
          value: "",
          allowServerOverride: true,
        }),
        request(["x-api-key"]),
      ),
    ).toEqual({ kind: "caller_override", in: "header", name: "X-Api-Key" });
  });

  describe("in the query", () => {
    const query = (overrides: Partial<HttpDeliveryPlan> = {}) =>
      plan({ in: "query", name: "api_key", prefix: "", ...overrides });
    const inject = { kind: "inject", in: "query", name: "api_key", value: "secret" } as const;

    it("injects over what the caller wrote, unless the manifest lets it win", () => {
      const written = request([], "?a=1&api%5Fkey=mine");
      expect(planHttpDeliveryInjection(query(), request())).toEqual(inject);
      expect(planHttpDeliveryInjection(query(), written)).toEqual(inject);
      expect(planHttpDeliveryInjection(query({ allowServerOverride: true }), written)).toEqual({
        kind: "caller_override",
        in: "query",
        name: "api_key",
      });
    });

    it("injects over the placeholder a masked URL brought back, override allowed or not", () => {
      const followed = request([], "?a=1&api_key=REDACTED");
      for (const allowServerOverride of [false, true]) {
        expect(planHttpDeliveryInjection(query({ allowServerOverride }), followed)).toEqual(inject);
      }
    });

    it("compares parameter names case-sensitively, and never with a header", () => {
      expect(
        planHttpDeliveryInjection(
          query({ allowServerOverride: true }),
          request(["api_key"], "?API_KEY=mine"),
        ),
      ).toEqual(inject);
      expect(
        planHttpDeliveryInjection(
          plan({ name: "X-Api-Key", allowServerOverride: true }),
          request([], "?X-Api-Key=mine"),
        ).kind,
      ).toBe("inject");
    });

    it("keeps the prefix literal, and injects no empty value", () => {
      expect(planHttpDeliveryInjection(query({ prefix: "v1." }), request())).toMatchObject({
        value: "v1.secret",
      });
      expect(planHttpDeliveryInjection(query({ value: "" }), request())).toEqual({ kind: "none" });
    });
  });
});

describe("applyHttpDelivery", () => {
  /** The decision on a request whose caller wrote `written`, and the headers it leaves. */
  const apply = (delivery: HttpDeliveryPlan | null, written: Record<string, string> = {}) => {
    const headers = new Headers(written);
    const decision = applyHttpDelivery(delivery, { url: "https://api.example.com/v1", headers });
    return { decision, headers: Object.fromEntries(headers) };
  };

  it("adds the prefixed credential when the caller wrote none", () => {
    expect(apply(plan())).toEqual({
      decision: { kind: "inject", in: "header", name: "Authorization", value: "Bearer secret" },
      headers: { authorization: "Bearer secret" },
    });
  });

  it("injects nothing without a plan, or with an empty value", () => {
    for (const nothing of [null, plan({ value: "" })]) {
      expect(apply(nothing)).toEqual({ decision: { kind: "none" }, headers: {} });
    }
  });

  it("replaces a case-insensitive caller header by default", () => {
    expect(apply(plan(), { authorization: "Bearer caller" }).headers).toEqual({
      authorization: "Bearer secret",
    });
  });

  it("keeps it when an override is allowed, the platform value empty or not", () => {
    for (const value of ["secret", ""]) {
      expect(
        apply(plan({ value, allowServerOverride: true }), { authorization: "Bearer caller" }),
      ).toEqual({
        decision: { kind: "caller_override", in: "header", name: "Authorization" },
        headers: { authorization: "Bearer caller" },
      });
    }
  });

  // Bun's `Headers` TypeError quotes the value: refused before it can be raised.
  it("throws an error naming the header, never a value that is no HTTP field value", () => {
    const secret = "SECRETKEY";
    for (const value of [`${secret}\r\nX-Evil: 1`, `${secret}\u20ac`, `${secret}\u0000`]) {
      let caught: unknown;
      try {
        apply(plan({ value }));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(InvalidHeaderValueError);
      expect((caught as Error).message).not.toContain(secret);
    }
  });

  it("decides a query credential without writing it, whatever its characters", () => {
    const query = plan({ in: "query", name: "key", prefix: "", value: "a\nb" });
    expect(apply(query, { key: "kept" })).toEqual({
      decision: { kind: "inject", in: "query", name: "key", value: "a\nb" },
      headers: { key: "kept" },
    });
  });
});

describe("resolveHttpDelivery — connection variables (AFPS §7.12)", () => {
  it("renders {$variable.<name>} beside {$credential.<field>} in the value template", () => {
    const plan = resolveHttpDelivery(
      "api_key",
      { api_key: "k" },
      {
        in: "header",
        name: "X-Key",
        valueFrom: { template: "{$variable.tenant}/{$credential.api_key}" },
      },
      { tenant: "acme" },
    );
    expect(plan!.value).toBe("acme/k");
  });

  it("renders a variable the connection does not hold as empty, like a missing field", () => {
    const plan = resolveHttpDelivery(
      "api_key",
      {},
      { in: "header", name: "X-Key", valueFrom: { template: "{$variable.tenant}" } },
    );
    expect(plan!.value).toBe("");
  });
});
