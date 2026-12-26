// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { describe, it, expect } from "bun:test";
import { runApiCall } from "../../src/resolvers/api-call-sequence.ts";

describe("runApiCall — a call that substitutes a credential field", () => {
  it("scrubs the injected value too, which no field holds as such", async () => {
    const injected = Buffer.from("user:pa55w0rd").toString("base64");
    const delivery = {
      in: "header",
      name: "Authorization",
      prefix: "Basic ",
      value: injected,
      allowServerOverride: false,
    } as const;
    const outcome = await runApiCall({
      integrationId: "@acme/api",
      target: "https://api.acme.com/{{username}}",
      headers: {},
      body: null,
      declaredUris: ["https://api.acme.com/**"],
      credentials: {
        credentials: { username: "user", password: "pa55w0rd" },
        authorizedUris: ["https://api.acme.com/**"],
        allowAllUris: false,
        delivery,
      },
      injectsCredential: () => true,
      attempt: () => ({
        init: { method: "GET", headers: { Authorization: `Basic ${injected}` } },
        injection: { kind: "inject", in: "header", name: "Authorization", value: "" },
      }),
      internalHost: () => false,
      resolveHost: async () => ["203.0.113.7"],
      fetchFn: (async () => {
        throw new Error(`refused Basic ${injected}`);
      }) as unknown as typeof fetch,
    });
    if (outcome.ok || outcome.stage !== "send") throw new Error("expected a transport failure");
    expect(outcome.failure.message).toStartWith("refused Basic ");
    expect(outcome.failure.message).not.toContain(injected);
  });
});
