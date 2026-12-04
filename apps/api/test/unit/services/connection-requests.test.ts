// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  coversRequest,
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
  connections: { scopesGranted: string[]; needsReconnection?: boolean }[],
  m: IntegrationManifest | null = manifest,
) =>
  coversRequest({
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

describe("coversRequest", () => {
  const full = { scopesGranted: ["read", "write"] };

  it("is covered when one of several connections holds the scopes", () => {
    expect(
      covering([{ scopesGranted: ["read"] }, { ...full, needsReconnection: true }, full]),
    ).toBe(true);
  });

  it("is not covered when every connection holds less", () => {
    expect(covering([{ scopesGranted: ["read"] }, { scopesGranted: ["write"] }])).toBe(false);
    expect(covering([])).toBe(false);
  });

  it("is not covered when the covering connection needs reconnection", () => {
    expect(covering([{ ...full, needsReconnection: true }])).toBe(false);
  });

  it("is not covered without a manifest to judge against", () => {
    expect(covering([full], null)).toBe(false);
  });
});

describe("recipientStatus", () => {
  const at = new Date();
  const status = (fulfilledAt: Date | null, declinedAt: Date | null, canConnect: boolean) =>
    recipientStatus({ fulfilledAt, declinedAt, canConnect });

  it("reads the stored answer: fulfilled over declined over unavailable over pending", () => {
    expect(status(null, null, true)).toBe("pending");
    expect(status(null, null, false)).toBe("unavailable");
    expect(status(null, at, false)).toBe("declined");
    expect(status(at, at, false)).toBe("fulfilled");
  });
});
