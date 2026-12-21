// SPDX-License-Identifier: Apache-2.0

/**
 * `refuse_broader_connections` (#2744): off by default; set for a space or for the organization,
 * which a space cannot lift, it refuses a run bound to a connection granting more of the
 * integration's catalog scopes than the agent asks (`409 excess_scopes`).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import {
  auditEvents,
  integrationConnections,
  orgPackageSettings,
  runs,
  schedules,
  spacePackages,
} from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedEndUser, seedPackage, seedPublishedVersion } from "../../helpers/seed.ts";
import { localIntegrationManifest } from "../../helpers/integration-manifests.ts";
import {
  inlineAgentManifest,
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { seedSchedulableAgent } from "../../helpers/schedule-fixtures.ts";
import { useFakeSandboxBackend, type FakeSandbox } from "../../helpers/fake-sandbox.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";

const app = getTestApp();

const AGENT = "@broader/agent";
const INTEGRATION = "@broader/svc";

let ctx: TestContext;
let sandboxes: FakeSandbox;

beforeAll(() => {
  sandboxes = useFakeSandboxBackend();
});
afterAll(() => sandboxes.close());
afterEach(waitForRunPipelineSettled);

/** The inline agent's manifest, asking the `read` scope of the integration. */
function agentAsking(): Record<string, unknown> {
  return {
    ...inlineAgentManifest([INTEGRATION]),
    integrations_configuration: {
      [INTEGRATION]: { tools: ["search"], scopes: ["read"], required: true },
    },
  };
}

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "broader" });
  const manifest = localIntegrationManifest({
    name: INTEGRATION,
    version: "1.0.0",
    auths: {
      primary: {
        type: "oauth2",
        authorizationEndpoint: "https://idp.example.com/authorize",
        tokenEndpoint: "https://idp.example.com/token",
        scopeCatalog: [
          { value: "openid", label: "Identity" },
          { value: "read", label: "Read" },
          { value: "write", label: "Write" },
        ],
      },
    },
    tools_policy: { search: {} },
  });
  await seedPackage({
    id: INTEGRATION,
    orgId: ctx.orgId,
    homeSpaceId: ctx.defaultSpaceId,
    type: "integration",
    source: "local",
    draftManifest: manifest,
  });
  await seedPublishedVersion(INTEGRATION, "1.0.0", {
    manifest: manifest as unknown as Record<string, unknown>,
  });
  await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
  await seedDefaultOrgModel(ctx);
  await seedSchedulableAgent({
    id: AGENT,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: ctx.user.id,
    manifest: { ...agentAsking(), name: AGENT, version: "1.0.0" },
  });
});

async function connect(scopesGranted: string[], accountId = "me@example.com"): Promise<string> {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: INTEGRATION,
      authKey: "primary",
      accountId,
      label: accountId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      endUserId: null,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "t" } }),
      scopesGranted,
    })
    .returning({ id: integrationConnections.id });
  return row!.id;
}

const send = (
  method: "POST" | "PATCH",
  path: string,
  body: unknown,
  headers: Record<string, string> = authHeaders(ctx),
) =>
  app.request(path, {
    method,
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const setSpace = (body: unknown) =>
  send("PATCH", `/api/integrations/${INTEGRATION}/settings`, body);
const ORG_SETTINGS = `/api/org-packages/${INTEGRATION}/settings`;
const setOrg = (body: unknown) => send("PATCH", ORG_SETTINGS, body, orgOnlyHeaders(ctx));

const inline = (path: "" | "/validate" = "") =>
  send("POST", `/api/runs/inline${path}`, { manifest: agentAsking(), prompt: "do it" });

async function expectExcess(res: Response) {
  expect(res.status).toBe(409);
  const body = (await res.json()) as { code: string; errors: Record<string, unknown>[] };
  expect(body.code).toBe("missing_integration_connection");
  expect(body.errors).toHaveLength(1);
  return body.errors[0]!;
}

async function readiness() {
  const res = await app.request(`/api/agents/${AGENT}/connection-readiness`, {
    headers: authHeaders(ctx),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    blocks_run: boolean;
    errors: { code: string; extra_scopes?: string[] }[];
    integrations: {
      resolution: { candidates: { scope_fit: string; extra_scopes: string[] }[] };
    }[];
  };
}

const switches = async () => {
  const [space] = await db
    .select()
    .from(spacePackages)
    .where(
      and(eq(spacePackages.spaceId, ctx.defaultSpaceId), eq(spacePackages.packageId, INTEGRATION)),
    );
  return [space!.blockUserConnections, space!.refuseBroaderConnections];
};

const switchAudits = async () =>
  (
    await db
      .select()
      .from(auditEvents)
      .where(
        inArray(auditEvents.action, [
          "integration.block_user_connections.updated",
          "integration.refuse_broader_connections.updated",
        ]),
      )
  ).map((event) => [event.action, event.after]);

describe("off by default", () => {
  it("runs on a broader connection, which readiness names", async () => {
    await connect(["openid", "read", "write"]);

    const res = await send("POST", `/api/agents/${AGENT}/run`, {});
    expect(res.status).toBe(201);

    const report = await readiness();
    expect(report.blocks_run).toBe(false);
    expect(report.integrations[0]!.resolution.candidates).toMatchObject([
      { scope_fit: "broader", extra_scopes: ["write"] },
    ]);
  });
});

describe("the space's refusal", () => {
  it("refuses the launch and readiness, naming the extra scopes", async () => {
    const connectionId = await connect(["read", "write"]);
    expect((await setSpace({ refuse_broader_connections: true })).status).toBe(200);

    const error = await expectExcess(await send("POST", `/api/agents/${AGENT}/run`, {}));
    expect(error).toMatchObject({
      field: `integrations.${INTEGRATION}`,
      code: "excess_scopes",
      connection_id: connectionId,
      extra_scopes: ["write"],
      required_scopes: ["read"],
      auth_key: "primary",
      remedy: "new_connection",
    });
    expect(error.message).toContain("refuse_broader_connections");
    expect(error.connect_url).toBeUndefined();
    expect(await db.select().from(runs)).toHaveLength(0);

    expect((await expectExcess(await inline())).code).toBe("excess_scopes");
    const report = await readiness();
    expect(report.blocks_run).toBe(true);
    expect(report.errors).toMatchObject([{ code: "excess_scopes", extra_scopes: ["write"] }]);
  });

  it("accepts a fitting connection and one whose only excess is an identity scope", async () => {
    await connect(["openid", "read"]);
    await setSpace({ refuse_broader_connections: true });

    expect((await inline("/validate")).status).toBe(200);
    expect((await readiness()).integrations[0]!.resolution.candidates).toMatchObject([
      { scope_fit: "exact", extra_scopes: [] },
    ]);
  });

  it("lists both of two own connections, naming the refused one's extra scopes", async () => {
    const narrow = await connect(["read"]);
    const broad = await connect(["read", "write"], "other@example.com");
    await setSpace({ refuse_broader_connections: true });

    const error = await expectExcess(await send("POST", `/api/agents/${AGENT}/run`, {}));
    expect(error).toMatchObject({
      code: "must_choose_connection",
      candidate_connections: [
        { id: narrow, extra_scopes: [] },
        { id: broad, extra_scopes: ["write"] },
      ],
    });
    expect(error.message).toContain("refuse_broader_connections");
  });

  // As `insufficient_scopes`: the verdict is the fire's, not the schedule's own choice.
  it("accepts a schedule's write and fails its fire, keeping it armed", async () => {
    const connectionId = await connect(["read", "write"]);
    await setSpace({ refuse_broader_connections: true });
    const create = (body: Record<string, unknown> = {}) =>
      send("POST", `/api/agents/${AGENT}/schedules`, { cron_expression: "0 9 * * *", ...body });

    const open = await expectExcess(await create());
    expect(open).toMatchObject({
      code: "must_choose_connection",
      candidate_connections: [{ id: connectionId, extra_scopes: ["write"] }],
    });
    const res = await create({ connection_overrides: { [INTEGRATION]: [connectionId] } });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };

    await triggerScheduledRun(id);

    const [run] = await db.select().from(runs).where(eq(runs.scheduleId, id));
    expect(run!.status).toBe("failed");
    expect(run!.error).toContain("refuse_broader_connections");
    const [schedule] = await db.select().from(schedules).where(eq(schedules.id, id));
    expect(schedule).toMatchObject({ enabled: true, disabledReason: null });
  });

  it("keeps saying it in an end user's schedule refusal", async () => {
    const { id: endUserId } = await seedEndUser({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      externalId: "eu",
    });
    const connectionId = await connect(["read", "write"]);
    await db
      .update(integrationConnections)
      .set({ userId: null, endUserId })
      .where(eq(integrationConnections.id, connectionId));
    await setSpace({ refuse_broader_connections: true });

    const error = await expectExcess(
      await send("POST", `/api/agents/${AGENT}/schedules`, {
        cron_expression: "0 9 * * *",
        actor: { endUserId },
      }),
    );
    expect(error.code).toBe("must_choose_connection");
    expect(error.message).toContain("end-user actor");
    expect(error.message).toContain("refuse_broader_connections");
  });
});

describe("the organization's refusal", () => {
  it("holds in a space that sets its own switch off", async () => {
    await connect(["read", "write"]);
    expect((await setOrg({ refuse_broader_connections: true })).status).toBe(200);
    expect((await setSpace({ refuse_broader_connections: false })).status).toBe(200);

    expect((await expectExcess(await inline())).code).toBe("excess_scopes");
  });

  it("is written and reset without moving the block", async () => {
    await setSpace({ block_user_connections: true, refuse_broader_connections: true });

    const res = await setOrg({ refuse_broader_connections: true });
    expect(await res.json()).toMatchObject({
      block_user_connections: false,
      refuse_broader_connections: true,
      overrides: {
        block_user_connections: [{ id: ctx.defaultSpaceId, value: true }],
        refuse_broader_connections: [{ id: ctx.defaultSpaceId, value: true }],
      },
    });
    await setOrg({ block_user_connections: true });
    const [org] = await db.select().from(orgPackageSettings);
    expect(org).toMatchObject({ blockUserConnections: true, refuseBroaderConnections: true });

    const reset = await send(
      "POST",
      `${ORG_SETTINGS}/reset`,
      { setting: "refuse_broader_connections", space_ids: [ctx.defaultSpaceId] },
      orgOnlyHeaders(ctx),
    );
    expect(reset.status).toBe(200);
    expect(await switches()).toEqual([true, false]);
    expect((await switchAudits()).at(-1)).toEqual([
      "integration.refuse_broader_connections.updated",
      { refused: false },
    ]);
  });
});

describe("PATCH /api/integrations/:packageId/settings", () => {
  it("writes and audits only the switch sent, and refuses an empty body", async () => {
    await setSpace({ block_user_connections: true });
    expect(await switches()).toEqual([true, false]);
    await setSpace({ refuse_broader_connections: true });
    expect(await switches()).toEqual([true, true]);
    await setSpace({ block_user_connections: false });
    expect(await switches()).toEqual([false, true]);

    expect((await setSpace({})).status).toBe(400);
    expect(await switchAudits()).toEqual([
      ["integration.block_user_connections.updated", { blocked: true }],
      ["integration.refuse_broader_connections.updated", { refused: true }],
      ["integration.block_user_connections.updated", { blocked: false }],
    ]);
  });

  it("is read back on the detail and the list, each level apart", async () => {
    await setOrg({ refuse_broader_connections: true });
    const headers = authHeaders(ctx);
    const detail = await app.request(`/api/integrations/${INTEGRATION}`, { headers });
    const list = await app.request(`/api/integrations?id=${INTEGRATION}`, { headers });
    const bodies = [
      await detail.json(),
      ((await list.json()) as { data: unknown[] }).data[0],
    ] as Record<string, unknown>[];
    for (const body of bodies) {
      expect(body).toMatchObject({
        refuse_broader_connections: false,
        organization: { refuse_broader_connections: true },
      });
    }
  });
});
