// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's defaults govern every space, so a credential confined to a space (the chat's
 * loopback bearer, bound to the conversation's spaces whether or not the person limited it, as a
 * pinned MCP endpoint's) is refused on every write of them: the model and proxy defaults, the
 * default OAuth client and the scope sets. The same person's session reaches the handler. The default OAuth client of an integration homed in
 * another member's personal space is a 404, as its client list is.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, orgOnlyHeaders, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedUnreachableSpace } from "../../helpers/seed.ts";
import { loopbackHeaders } from "../../helpers/loopback.ts";
import { orgPermissions, presetPermissions } from "../../../src/lib/permissions.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";

const app = getTestApp();

const INTEGRATION = "@myorg/gmail";
const manifest = {
  type: "integration",
  schema_version: "0.1",
  name: INTEGRATION,
  version: "0.1.0",
  display_name: "Gmail",
  description: "Gmail integration",
  source: {
    kind: "local",
    server: {
      type: "node",
      entry_point: "server/index.js",
      mcp_config: { command: "node", args: ["server/index.js"] },
    },
  },
  auths: {
    google: {
      type: "oauth2",
      authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      token_endpoint: "https://oauth2.googleapis.com/token",
      required_scopes: ["openid", "email"],
      authorized_uris: ["https://www.googleapis.com/**"],
      delivery: {
        http: { in: "header", name: "Authorization", prefix: "Bearer ", value: "{$credential.x}" },
      },
    },
  },
} as unknown as IntegrationManifest;

let ctx: TestContext;

/** The org owner's chat bearer for a conversation in the default space, `restricted` to it or not. */
const chat = (restricted: boolean) =>
  loopbackHeaders(ctx, ctx.orgId, {
    orgRole: "owner",
    permissions: [...orgPermissions("owner"), ...presetPermissions("admin")],
    spaceIds: [ctx.defaultSpaceId],
    restricted,
  });

const put = (path: string, headers: Record<string, string>, body: unknown) =>
  app.request(path, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "myorg" });
  await seedPackage({
    id: INTEGRATION,
    orgId: ctx.orgId,
    type: "integration",
    draftManifest: manifest,
  });
});

describe("a credential confined to a space writes no organization default", () => {
  const writes = (headers: Record<string, string>) =>
    [
      ["PUT /api/models/default", () => put("/api/models/default", headers, { modelId: null })],
      [
        "POST /api/models/apply (default_model_id)",
        () =>
          app.request("/api/models/apply", {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ config_id: crypto.randomUUID(), default_model_id: "m" }),
          }),
      ],
      ["PUT /api/proxies/default", () => put("/api/proxies/default", headers, { proxyId: null })],
      [
        "PUT …/default-client",
        () =>
          put(`/api/org-integrations/${INTEGRATION}/auths/google/default-client`, headers, {
            client_ref: "none",
          }),
      ],
      [
        "POST …/scope-sets",
        () =>
          app.request(`/api/org-integrations/${INTEGRATION}/auths/google/scope-sets`, {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Reading", scopes: ["openid"] }),
          }),
      ],
    ] as const;

  it("refuses each door with 403 to the chat's bearer, limited or not", async () => {
    for (const restricted of [true, false]) {
      for (const [label, call] of writes(chat(restricted))) {
        const res = await call();
        expect([restricted, label, res.status]).toEqual([restricted, label, 403]);
      }
    }
  });

  it("does not refuse the same person's session", async () => {
    for (const [label, call] of writes(orgOnlyHeaders(ctx))) {
      const res = await call();
      expect([label, res.status === 403]).toEqual([label, false]);
    }
  });
});

describe("the default OAuth client of an integration homed in a personal space", () => {
  it("is a 404 for an administrator who does not see that space", async () => {
    const personal = "@myorg/personal-gmail";
    await seedPackage({
      id: personal,
      orgId: ctx.orgId,
      type: "integration",
      draftManifest: { ...manifest, name: personal } as unknown as IntegrationManifest,
      homeSpaceId: await seedUnreachableSpace(ctx.orgId),
    });
    const res = await put(
      `/api/org-integrations/${personal}/auths/google/default-client`,
      orgOnlyHeaders(ctx),
      { client_ref: crypto.randomUUID() },
    );
    expect(res.status).toBe(404);
  });
});
