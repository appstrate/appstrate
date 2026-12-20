// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { manifestServerRead, toolSnapshot } from "../integration-tool-snapshot.ts";

const CONNECTION = "11111111-1111-4111-8111-111111111111";
const detail = (overrides: Partial<Parameters<typeof toolSnapshot>[0]> = {}) => ({
  active: true,
  tool_snapshot: null,
  manifest: {},
  auths: [],
  ...overrides,
});
const listed = (connectionId: string | null) => ({
  connection_id: connectionId,
  listed_at: "2026-11-20T10:00:00.000Z",
  truncated: false,
  added: 0,
  missing: 0,
  modified: 0,
});
type Manifest = Parameters<typeof toolSnapshot>[0]["manifest"];
const OAUTH = { auths: { oauth: { type: "oauth2" } } } as unknown as Manifest;

describe("toolSnapshot", () => {
  it("offers the listing of a Streamable HTTP remote server only", () => {
    expect(toolSnapshot(detail(), "available", true)).toBeDefined();
    expect(toolSnapshot(detail(), "sse", true)).toBeUndefined();
    expect(toolSnapshot(detail(), null, true)).toBeUndefined();
  });

  it("names the connection the server was listed with", () => {
    const snapshot = toolSnapshot(
      detail({
        tool_snapshot: listed(CONNECTION),
        auths: [{ connections: [{ id: CONNECTION, label: "Compte de Léa" }] }],
      }),
      "available",
      true,
    );
    expect(snapshot?.connectionLabel).toBe("Compte de Léa");
    expect(toolSnapshot(detail(), "available", true)?.connectionLabel).toBeNull();
  });

  it("names the first reason the refresh would be refused", () => {
    const block = (
      published: boolean,
      active: boolean,
      availability: "available" | "no_connection",
    ) => toolSnapshot(detail({ active }), availability, published)?.refreshBlock;
    expect(block(true, true, "available")).toBeNull();
    expect(block(false, false, "available")).toBe("unpublished");
    expect(block(true, false, "available")).toBe("inactive");
    expect(block(true, true, "no_connection")).toBe("no_connection");
  });

  it("says a listing was read without a connection only for a server that takes one", () => {
    const without = (manifest: Manifest, connectionId: string | null) =>
      toolSnapshot(detail({ manifest, tool_snapshot: listed(connectionId) }), "available", true)
        ?.readWithoutConnection;
    expect(without(OAUTH, null)).toBe(true);
    expect(without(OAUTH, CONNECTION)).toBe(false);
    expect(without({}, null)).toBe(false);
    expect(
      toolSnapshot(detail({ manifest: OAUTH }), "available", true)?.readWithoutConnection,
    ).toBe(false);
  });

  it("says the next read goes without a connection when the reader reaches none", () => {
    const next = (manifest: Manifest, connections: { id: string; label: string }[]) =>
      toolSnapshot(detail({ manifest, auths: [{ connections }] }), "available", true)
        ?.refreshWithoutConnection;
    expect(next(OAUTH, [])).toBe(true);
    expect(next(OAUTH, [{ id: CONNECTION, label: "Compte de Léa" }])).toBe(false);
    expect(next({}, [])).toBe(false);
  });
});

describe("manifestServerRead", () => {
  const remote = {
    source: {
      kind: "remote",
      remote: { url: "https://mcp.acme.test/mcp", transport: "streamable-http" },
    },
    auths: { oauth: { type: "oauth2" } },
  } as unknown as Parameters<typeof manifestServerRead>[0];
  const optional = {
    ...remote,
    _meta: { "dev.appstrate/connection": { requirement: "optional" } },
  };
  const templated = {
    ...remote,
    source: {
      kind: "remote",
      remote: { url: "https://{$variable.tenant}.acme.test/mcp", transport: "streamable-http" },
    },
  };
  const unauthenticated = { source: remote.source } as Parameters<typeof manifestServerRead>[0];
  const noAccount = { auths: [{ connections: [] }] };
  const account = { auths: [{ connections: [{}] }] };

  it("reads a static URL's server with no account, whether the connection is optional or required", () => {
    expect(manifestServerRead(optional, noAccount, true)).toBe("available");
    expect(manifestServerRead(remote, noAccount, true)).toBe("available");
    expect(manifestServerRead(remote, account, true)).toBe("available");
    expect(manifestServerRead(unauthenticated, { auths: [] }, false)).toBe("available");
  });

  it("reads a URL built from a connection's variables only with an account", () => {
    expect(manifestServerRead(templated, noAccount, true)).toBe("no_connection");
    expect(manifestServerRead(templated, account, true)).toBe("available");
  });
});
