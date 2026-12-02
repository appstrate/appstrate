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
  it("is unavailable once the recipient can no longer connect in the space", () => {
    expect(status({ canConnect: false })).toBe("unavailable");
  });

  it("keeps a decline and a covering connection over the lost right", () => {
    expect(status({ canConnect: false, declinedAt: new Date() })).toBe("declined");
    expect(status({ canConnect: false, connections: [{ scopesGranted: ["read", "write"] }] })).toBe(
      "fulfilled",
    );
  });

  it("is pending with no connection", () => {
    expect(status({})).toBe("pending");
  });

  it("is fulfilled by one connection covering the request", () => {
    expect(
      status({
        connections: [{ scopesGranted: ["read"] }, { scopesGranted: ["read", "write"] }],
      }),
    ).toBe("fulfilled");
  });

  it("is pending when every connection covers less, or needs reconnection", () => {
    expect(status({ connections: [{ scopesGranted: ["read"] }] })).toBe("pending");
    expect(
      status({ connections: [{ scopesGranted: ["read", "write"], needsReconnection: true }] }),
    ).toBe("pending");
  });

  it("is declined when they declined and no connection covers the request", () => {
    expect(status({ declinedAt: new Date() })).toBe("declined");
    expect(status({ declinedAt: new Date(), connections: [{ scopesGranted: ["read"] }] })).toBe(
      "declined",
    );
  });

  it("is fulfilled by a covering connection whatever the decline says", () => {
    expect(
      status({
        declinedAt: new Date(),
        connections: [{ scopesGranted: ["read", "write"] }],
      }),
    ).toBe("fulfilled");
  });

  it("is pending with no manifest to judge against, declined if they declined", () => {
    const connections = [{ scopesGranted: ["read", "write"] }];
    expect(status({ manifest: null, connections })).toBe("pending");
    expect(status({ manifest: null, connections, declinedAt: new Date() })).toBe("declined");
  });
});
