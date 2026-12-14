// SPDX-License-Identifier: Apache-2.0

/**
 * The destination of an `invoke_operation` call on an org-wide connection when the caller names
 * no space: an operation's declared default, unconditional or read from its body.
 */

import { describe, it, expect } from "bun:test";
import { registerTestPlatformApp } from "../../../helpers/platform-app.ts";
import { resolveCallSpace } from "../../../../src/modules/mcp/call-space.ts";
import { orgSpace } from "./helpers.ts";

await registerTestPlatformApp();

const personal = orgSpace("spc_personal", "Perso", "admin", true, []);
const team = orgSpace("spc_team", "Équipe", "admin", false, []);
const policy = { reachable: [personal, team] };
const path_params = { packageId: "@acme/mail", authKey: "api" };

const destination = (operation_id: string, args: Record<string, unknown> = {}) =>
  resolveCallSpace("invoke_operation", { operation_id, path_params, ...args }, policy);

describe("resolveCallSpace — request-space defaults", () => {
  for (const operation_id of [
    "initiateIntegrationConnect",
    "initiateIntegrationOAuth",
    "importIntegrationConnection",
  ]) {
    it(`${operation_id}: a new connection opens from the personal space`, () => {
      expect(destination(operation_id)).toEqual({ kind: "space", id: personal.id });
      expect(destination(operation_id, { body: { scopes: [] } })).toEqual({
        kind: "space",
        id: personal.id,
      });
    });

    it(`${operation_id}: a reconnect keeps the caller's choice`, () => {
      const body = { connection_id: crypto.randomUUID() };
      expect(destination(operation_id, { body })).toEqual({ kind: "space", id: undefined });
      expect(destination(operation_id, { body, space_id: team.id })).toEqual({
        kind: "space",
        id: team.id,
      });
    });

    it(`${operation_id}: a named space wins over the default`, () => {
      expect(destination(operation_id, { space_id: team.id })).toEqual({
        kind: "space",
        id: team.id,
      });
    });
  }

  it("reads one integration from the personal space, a named space winning", () => {
    expect(destination("getIntegration", { path_params: { packageId: "@acme/mail" } })).toEqual({
      kind: "space",
      id: personal.id,
    });
    expect(
      destination("getIntegration", {
        path_params: { packageId: "@acme/mail" },
        space_id: team.id,
      }),
    ).toEqual({ kind: "space", id: team.id });
  });

  it("leaves the integration list to the caller's choice", () => {
    expect(destination("listIntegrations", { path_params: undefined })).toEqual({
      kind: "space",
      id: undefined,
    });
  });

  it("keeps the inline-source default of a remote run", () => {
    expect(destination("createRemoteRun", { body: { source: { kind: "inline" } } })).toEqual({
      kind: "space",
      id: personal.id,
    });
    expect(
      destination("createRemoteRun", { body: { source: { kind: "registry", packageId: "@a/b" } } }),
    ).toEqual({ kind: "space", id: undefined });
  });
});
