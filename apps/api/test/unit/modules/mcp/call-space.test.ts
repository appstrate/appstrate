// SPDX-License-Identifier: Apache-2.0

/**
 * The destination of an `invoke_operation` call on an org-wide connection when the caller names
 * no space: an operation's declared default, unconditional or read from its body, either before
 * the space the conversation designates or only without one.
 */

import { describe, it, expect } from "bun:test";
import { registerTestPlatformApp } from "../../../helpers/platform-app.ts";
import { resolveCallSpace } from "../../../../src/modules/mcp/call-space.ts";
import { orgSpace } from "./helpers.ts";

await registerTestPlatformApp();

const personal = orgSpace("spc_personal", "Perso", "admin", true, []);
const team = orgSpace("spc_team", "Équipe", "admin", false, []);
const other = orgSpace("spc_other", "Ventes", "admin", false, []);
const reachable = [personal, team, other];
const path_params = { packageId: "@acme/mail", authKey: "api" };

/** Where a call lands: undesignated, or from a conversation opened in `origin`. */
const destination = (
  operation_id: string,
  args: Record<string, unknown> = {},
  originSpaceId?: string,
) => {
  const resolved = resolveCallSpace(
    "invoke_operation",
    { operation_id, path_params, ...args },
    { reachable, originSpaceId },
  );
  expect(resolved.kind).toBe("space");
  return resolved.kind === "space" ? resolved.id : null;
};

const CONNECT_DOORS = [
  "initiateIntegrationConnect",
  "initiateIntegrationOAuth",
  "importIntegrationConnection",
];

describe("resolveCallSpace — personal fallback", () => {
  for (const operation_id of CONNECT_DOORS) {
    it(`${operation_id}: a new connection opens from the personal space only when none is designated`, () => {
      expect(destination(operation_id)).toBe(personal.id);
      expect(destination(operation_id, { body: { scopes: [] } })).toBe(personal.id);
      expect(destination(operation_id, {}, team.id)).toBe(team.id);
    });

    it(`${operation_id}: a reconnect keeps the caller's choice`, () => {
      const body = { connection_id: crypto.randomUUID() };
      expect(destination(operation_id, { body })).toBeUndefined();
      expect(destination(operation_id, { body }, team.id)).toBe(team.id);
      expect(destination(operation_id, { body, space_id: other.id })).toBe(other.id);
    });

    it(`${operation_id}: a named space wins over the default and the origin`, () => {
      expect(destination(operation_id, { space_id: other.id })).toBe(other.id);
      expect(destination(operation_id, { space_id: other.id }, team.id)).toBe(other.id);
    });
  }

  it("reads one integration from the personal space only when none is designated", () => {
    const args = { path_params: { packageId: "@acme/mail" } };
    expect(destination("getIntegration", args)).toBe(personal.id);
    expect(destination("getIntegration", args, team.id)).toBe(team.id);
    expect(destination("getIntegration", { ...args, space_id: other.id })).toBe(other.id);
  });

  it("falls back to nothing without a personal space", () => {
    const resolved = resolveCallSpace(
      "invoke_operation",
      { operation_id: "initiateIntegrationConnect", path_params },
      { reachable: [team, other] },
    );
    expect(resolved).toEqual({ kind: "space", id: undefined });
  });

  it("leaves the integration list to the caller's choice", () => {
    expect(destination("listIntegrations", { path_params: undefined })).toBeUndefined();
    expect(destination("listIntegrations", { path_params: undefined }, team.id)).toBe(team.id);
  });
});

describe("resolveCallSpace — personal first", () => {
  it("creates a package and runs an inline source in the personal space, over the origin", () => {
    expect(destination("createAgent", { path_params: undefined }, team.id)).toBe(personal.id);
    const inline = { body: { source: { kind: "inline" } } };
    expect(destination("createRemoteRun", inline)).toBe(personal.id);
    expect(destination("createRemoteRun", inline, team.id)).toBe(personal.id);
    const registry = { body: { source: { kind: "registry", packageId: "@a/b" } } };
    expect(destination("createRemoteRun", registry)).toBeUndefined();
    expect(destination("createRemoteRun", registry, team.id)).toBe(team.id);
  });
});

describe("resolveCallSpace — integration_tool", () => {
  const args = { kind: "integration_tool", id: "@acme/mail" };

  it("asks an agent for no space, its person's integrations being of none it could name", () => {
    const agent = [
      orgSpace("spc_personal", "Perso", "admin", true, [], "own_list"),
      orgSpace("spc_team", "Équipe", "admin", false, [], "own_list"),
    ];
    expect(resolveCallSpace("describe", args, { reachable: agent })).toEqual({ kind: "none" });
  });

  it("keeps an external client's choice", () => {
    expect(resolveCallSpace("describe", args, { reachable }).kind).toBe("space");
  });
});
