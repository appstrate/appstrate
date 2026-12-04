// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  coveringConnectionId,
  missingScopesOfRequest,
  recipientStatus,
} from "../../../src/services/connection-requests.ts";

const delivery = {
  http: { in: "header", name: "Authorization", prefix: "Bearer ", value: "{$credential.x}" },
};

const manifest = {
  type: "integration",
  schema_version: "0.1",
  name: "@myorg/gmail",
  version: "0.1.0",
  display_name: "Gmail",
  description: "Gmail",
  source: { kind: "none" },
  auths: {
    google: {
      type: "oauth2",
      authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      token_endpoint: "https://oauth2.googleapis.com/token",
      required_scopes: ["read"],
      scope_catalog: [
        { value: "read", label: "Read" },
        { value: "write", label: "Write" },
      ],
      authorized_uris: ["https://www.googleapis.com/**"],
      delivery,
    },
    key: {
      type: "api_key",
      // Scopes a non-oauth2 auth should never be asked for: only the type guard keeps them out.
      required_scopes: ["read"],
      credentials: { schema: { type: "object", properties: { x: { type: "string" } } } },
      authorized_uris: ["https://api.example.com/**"],
      delivery,
    },
  },
} as unknown as IntegrationManifest;

const covering = (
  connections: { id: string; scopesGranted: string[]; needsReconnection?: boolean }[],
  m = manifest,
) =>
  coveringConnectionId({
    manifest: m,
    authKey: "google",
    setScopes: ["write"],
    connections: connections.map((c) => ({ needsReconnection: false, ...c })),
  });

describe("missingScopesOfRequest", () => {
  it("expects the auth's required scopes and the set's scopes", () => {
    const input = { manifest, authKey: "google", setScopes: ["write"] };
    expect(missingScopesOfRequest({ ...input, granted: [] })).toEqual(["read", "write"]);
    expect(missingScopesOfRequest({ ...input, granted: ["read"] })).toEqual(["write"]);
    expect(missingScopesOfRequest({ ...input, granted: ["read", "write"] })).toEqual([]);
  });

  it("ignores a set scope the catalog no longer lists", () => {
    expect(
      missingScopesOfRequest({
        manifest,
        authKey: "google",
        setScopes: ["write", "retired"],
        granted: ["read", "write"],
      }),
    ).toEqual([]);
  });

  it("expects no scope of a non-oauth2 auth", () => {
    expect(
      missingScopesOfRequest({ manifest, authKey: "key", setScopes: [], granted: [] }),
    ).toEqual([]);
  });
});

describe("coveringConnectionId", () => {
  const full = { id: "full", scopesGranted: ["read", "write"] };

  it("picks the connection that covers the request, among several", () => {
    expect(covering([{ id: "less", scopesGranted: ["read"] }, full])).toBe("full");
  });

  it("finds none when every connection covers less", () => {
    expect(covering([{ id: "less", scopesGranted: ["read"] }])).toBeNull();
  });

  it("finds none when the covering connection needs reconnection", () => {
    expect(covering([{ ...full, needsReconnection: true }])).toBeNull();
  });

  it("finds none without a manifest to judge against", () => {
    expect(covering([full], null as unknown as typeof manifest)).toBeNull();
  });
});

describe("recipientStatus", () => {
  const at = new Date();
  const cases: [
    string,
    Parameters<typeof recipientStatus>[0],
    ReturnType<typeof recipientStatus>,
  ][] = [
    ["pending", { fulfilledAt: null, declinedAt: null, canConnect: true }, "pending"],
    [
      "unavailable once they cannot connect",
      { fulfilledAt: null, declinedAt: null, canConnect: false },
      "unavailable",
    ],
    [
      "declined over the lost right",
      { fulfilledAt: null, declinedAt: at, canConnect: false },
      "declined",
    ],
    [
      "fulfilled over the lost right",
      { fulfilledAt: at, declinedAt: null, canConnect: false },
      "fulfilled",
    ],
    [
      "fulfilled whatever the decline says",
      { fulfilledAt: at, declinedAt: at, canConnect: true },
      "fulfilled",
    ],
  ];

  it("reads the stored answer", () => {
    for (const [name, input, expected] of cases) {
      expect({ name, status: recipientStatus(input) }).toEqual({ name, status: expected });
    }
  });
});
