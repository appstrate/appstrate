// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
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

const status = (
  overrides: Partial<Omit<Parameters<typeof recipientStatus>[0], "connections">> & {
    connections?: { scopesGranted: string[]; needsReconnection?: boolean }[];
  },
) =>
  recipientStatus({
    declinedAt: null,
    canConnect: true,
    manifest,
    authKey: "google",
    setScopes: ["write"],
    ...overrides,
    connections: (overrides.connections ?? []).map((c) => ({
      needsReconnection: false,
      ...c,
    })),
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

describe("recipientStatus", () => {
  const covering = { scopesGranted: ["read", "write"] };
  const declinedAt = new Date();
  const cases: [string, Parameters<typeof status>[0], ReturnType<typeof status>][] = [
    ["unavailable once the recipient can no longer connect", { canConnect: false }, "unavailable"],
    ["declined over the lost right", { canConnect: false, declinedAt }, "declined"],
    [
      "fulfilled by a covering connection over the lost right",
      { canConnect: false, connections: [covering] },
      "fulfilled",
    ],
    ["pending with no connection", {}, "pending"],
    [
      "fulfilled by one of several connections covering the request",
      { connections: [{ scopesGranted: ["read"] }, covering] },
      "fulfilled",
    ],
    [
      "pending when every connection covers less",
      { connections: [{ scopesGranted: ["read"] }] },
      "pending",
    ],
    [
      "pending when the covering connection needs reconnection",
      { connections: [{ ...covering, needsReconnection: true }] },
      "pending",
    ],
    ["declined when no connection covers the request", { declinedAt }, "declined"],
    [
      "declined when the connection covers less",
      { declinedAt, connections: [{ scopesGranted: ["read"] }] },
      "declined",
    ],
    [
      "fulfilled by a covering connection whatever the decline says",
      { declinedAt, connections: [covering] },
      "fulfilled",
    ],
    [
      "pending with no manifest to judge against",
      { manifest: null, connections: [covering] },
      "pending",
    ],
    [
      "declined with no manifest when they declined",
      { manifest: null, connections: [covering], declinedAt },
      "declined",
    ],
  ];

  it("derives the status of each case", () => {
    for (const [name, input, expected] of cases) {
      expect({ name, status: status(input) }).toEqual({ name, status: expected });
    }
  });
});
