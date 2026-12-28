// SPDX-License-Identifier: Apache-2.0

/**
 * An inline run launched from a space where the integration it requires is NOT active answers the
 * same actionable 409 `integration_not_active` to every credential. The integration is homed in
 * another team space where it is switched off, so the caller's personal space, which derives what
 * the teams the caller runs agents in have active, does not have it; the caller holds an
 * organization-scope connection to it and names it in `connection_overrides`.
 *
 * A credential bound to a SET of spaces (a message's bearer) enters ONE space per request,
 * so the dependency check, judged over the entered space alone, used to answer an opaque
 * `404 Package not found` where a session got the 409.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { db } from "@appstrate/db/client";
import { eq } from "drizzle-orm";
import { integrationConnections, runs } from "@appstrate/db/schema";
import { holdRunTreeScope } from "../../../src/services/run-tree.ts";
import { getTestApp } from "../../helpers/app.ts";
import { seedRun } from "../../helpers/seed.ts";
import { truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { messageHeaders } from "../../helpers/message-headers.ts";
import {
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
  inlineAgentManifest,
  seedConnectionTestIntegration,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { useFakeSandboxBackend, type FakeSandbox } from "../../helpers/fake-sandbox.ts";
import { orgPermissions, presetPermissions } from "../../../src/lib/permissions.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { activatePackage, deactivatePackage } from "../../../src/services/space-packages.ts";

const app = getTestApp();

/** The instance's sandbox backend for these launches: their agents declare a local integration. */
let fakeSandbox: FakeSandbox | undefined;
const INTEGRATION = "@alpha/integ-cle";

let ctx: TestContext;
let personalId: string;
let connectionId: string;
/** The message whose bearer launches: it holds the integration, on the caller's connection. */
let messageId: string;
let release: () => void;

afterEach(() => release());

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "alpha" });
  personalId = (await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id)).id;
  // Homed in the team space Default, switched off there.
  await seedConnectionTestIntegration(ctx, INTEGRATION);
  await deactivatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: INTEGRATION,
      authKey: "primary",
      accountId: "acct-org",
      orgId: ctx.orgId,
      spaceId: null, // organization scope: usable in every space
      userId: ctx.user.id,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "secret-value" } }),
      scopesGranted: [],
      label: "Ma connexion",
    })
    .returning({ id: integrationConnections.id });
  connectionId = row!.id;
  const message = await seedRun({
    packageId: null,
    orgId: ctx.orgId,
    spaceId: personalId,
    userId: ctx.user.id,
    status: "success",
  });
  messageId = message.id;
  release = holdRunTreeScope(messageId, {
    integrationVersions: { [INTEGRATION]: { version: "1.0.0", source: "version" } },
    connections: {
      [INTEGRATION]: [
        { connectionId, source: "member_pin", label: "Ma connexion", accountId: "acct-org" },
      ],
    },
    tools: new Map([[INTEGRATION, { withheld: new Set() }]]),
    apiAccess: new Map([[INTEGRATION, {}]]),
    skills: new Set(),
  });
});

function launch(headers: Record<string, string>) {
  return app.request("/api/runs/inline", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      manifest: inlineAgentManifest([INTEGRATION], { required: [INTEGRATION] }),
      prompt: "use the existing connection",
      connection_overrides: { [INTEGRATION]: [connectionId] },
    }),
  });
}

function chatBearer(spaceIds: string[]) {
  return {
    ...messageHeaders(ctx, ctx.orgId, {
      permissions: [...orgPermissions("owner"), ...presetPermissions("admin"), "mcp:read"],
      spaceIds,
      restricted: false,
      run: { id: messageId, injectedSkills: { skills: {} } },
    }),
    "X-Space-Id": personalId,
  };
}

async function expectInactive(res: Response) {
  const body = (await res.json()) as {
    code: string;
    errors?: { code: string }[];
    active_in_spaces?: { id: string }[];
  };
  expect(res.status).toBe(409);
  expect(body.code).toBe("missing_integration_connection");
  expect(body.errors?.map((e) => e.code)).toContain("integration_not_active");
  expect(body.active_in_spaces?.map((s) => s.id)).toEqual([]);
}

describe("POST /api/runs/inline — a required integration inactive in the entered space", () => {
  it("answers a session with the actionable 409", async () => {
    await expectInactive(await launch({ ...authHeaders(ctx), "X-Space-Id": personalId }));
  });

  it("answers a message's bearer with the same 409, not a 404", async () => {
    await expectInactive(await launch(chatBearer([personalId, ctx.defaultSpaceId])));
  });

  it("runs in the personal space with the same named connection once a team the owner runs agents in has the integration active", async () => {
    const headers = chatBearer([personalId, ctx.defaultSpaceId]);
    const restore = await installRuntimeBoundSystemPackages();
    fakeSandbox = useFakeSandboxBackend();
    try {
      await seedDefaultOrgModel(ctx);
      await expectInactive(await launch(headers));
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
      const result = await launch(headers);
      expect(result.status, await result.clone().text()).toBe(201);
      const { id } = (await result.json()) as { id: string };
      const [run] = await db.select().from(runs).where(eq(runs.id, id));
      expect(run).toMatchObject({
        spaceId: personalId,
        resolvedConnections: {
          [INTEGRATION]: [{ connectionId, source: "run_override" }],
        },
      });
    } finally {
      await waitForRunPipelineSettled();
      restore();
      fakeSandbox?.close();
    }
  });

  it("keeps a package outside the bearer's own spaces unreachable (404)", async () => {
    const res = await launch(chatBearer([personalId]));
    expect(res.status).toBe(404);
  });
});
