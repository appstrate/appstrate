// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach, beforeAll, afterAll } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { asc, eq } from "drizzle-orm";
import { auditEvents, schedules } from "@appstrate/db/schema";
import {
  createTestContext,
  createTestUser,
  addOrgMember,
  authHeaders,
  memberContext,
  memberHolding,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedSchedule,
  seedRun,
  seedEndUser,
  seedApiKey,
  seedOrgModel,
  seedOrgModelProviderOAuth,
} from "../../helpers/seed.ts";
import { publishAndInstall, seedDivergedAgent } from "../../helpers/schedule-fixtures.ts";
import {
  seedConnectionTestIntegration,
  seedIntegrationConnection,
} from "../../helpers/run-connection-fixtures.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { schedulesPaths } from "../../../src/openapi/paths/schedules.ts";
import { responses } from "../../../src/openapi/responses.ts";
import { useFakeSandboxBackend, type FakeSandbox } from "../../helpers/fake-sandbox.ts";

const app = getTestApp();

/**
 * The instance's sandbox backend: these agents declare a local integration, so a write arming a
 * schedule that would carry it is refused on an instance with none (`sandbox_backend_missing`).
 */
let fakeSandbox: FakeSandbox | undefined;
beforeAll(() => {
  fakeSandbox = useFakeSandboxBackend();
});
afterAll(() => {
  fakeSandbox?.close();
});

describe("Schedules API", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
  });

  function agentId(name: string) {
    return `@${ctx.org.slug}/${name}`;
  }

  /**
   * Publish a seeded agent's draft and install it — what every schedule
   * fixture on a WRITE route needs. Both write routes now validate against the
   * manifest the schedule will fire, which with no `version_override` is the
   * published one, so a draft-only agent 404s `no_published_version` at the
   * write instead of at every tick. Read/delete fixtures are unaffected and
   * deliberately do not publish.
   */
  async function publish(id: string) {
    await publishAndInstall({
      id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
    });
  }

  /**
   * A published agent declaring one integration, and `count` of the caller's
   * own connections on it — what a `connection_overrides` write may name: its
   * keys must be declared integrations.
   */
  async function agentWithConnections(name: string, count: number) {
    const integration = agentId("svc");
    await seedConnectionTestIntegration(ctx, integration);
    const fid = agentId(name);
    const agent = await seedAgent({
      id: fid,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: fid,
        version: "1.0.0",
        type: "agent",
        schema_version: "0.2",
        display_name: "Connection Agent",
        dependencies: { integrations: { [integration]: "^1.0.0" } },
        integrations_configuration: { [integration]: { tools: ["search"] } },
      },
      draftContent: "Search for something.",
    });
    await publish(fid);
    const ids = await Promise.all(
      Array.from({ length: count }, () => seedIntegrationConnection(ctx, integration)),
    );
    return { agent, integration, ids };
  }

  describe("GET /api/schedules", () => {
    it("returns empty list when no schedules exist", async () => {
      const res = await app.request("/api/schedules", {
        headers: authHeaders(ctx),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.object).toBe("list");
      expect(body.data).toBeArray();
      expect(body.data).toHaveLength(0);
    });

    it("returns schedules for the org", async () => {
      const fid = agentId("sched-agent");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
        name: "Hourly",
      });

      const res = await app.request("/api/schedules", {
        headers: authHeaders(ctx),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.object).toBe("list");
      expect(body.data.length).toBeGreaterThanOrEqual(1);
      expect(body.data[0].name).toBe("Hourly");
    });
  });

  describe("POST /api/agents/:scope/:name/schedules — input validation", () => {
    const inputSchema = {
      type: "object",
      properties: {
        email: { type: "string", description: "User email" },
        note: { type: "string", description: "Optional note" },
      },
      required: ["email"],
    };

    async function seedAgentWithInput() {
      const fid = agentId("input-sched");
      const agent = await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        draftManifest: {
          name: fid,
          version: "0.1.0",
          type: "agent",
          description: "Agent with required input",
          input: { schema: inputSchema },
        },
        draftContent: "Process {{email}}",
      });
      await publish(fid);
      return agent;
    }

    it("returns 400 when required input field is missing", async () => {
      await seedAgentWithInput();
      const fid = agentId("input-sched");

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * 1-5",
          input: { note: "hello" },
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.detail).toContain("email");
    });

    it("returns 400 when input is omitted and schema has required fields", async () => {
      await seedAgentWithInput();
      const fid = agentId("input-sched");

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * 1-5",
        }),
      });

      expect(res.status).toBe(400);
    });

    it("returns 400 when required field is empty string", async () => {
      await seedAgentWithInput();
      const fid = agentId("input-sched");

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * 1-5",
          input: { email: "" },
        }),
      });

      expect(res.status).toBe(400);
    });

    it("creates schedule when required input is provided", async () => {
      await seedAgentWithInput();
      const fid = agentId("input-sched");

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * 1-5",
          input: { email: "test@example.com" },
        }),
      });

      expect(res.status).toBe(201);
    });

    /**
     * The create route refuses a bad input "at this write rather than silently
     * each tick". PUT had adopted only the locked-field half of that rule, so
     * it answered 200 and the schedule then failed at EVERY fire — visible
     * only in the schedule's own failure record.
     */
    it("refuses a PUT that replaces input with a value the schema rejects", async () => {
      await seedAgentWithInput();
      const fid = agentId("input-sched");

      const created = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * 1-5",
          input: { email: "test@example.com" },
        }),
      });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as any;

      const res = await app.request(`/api/schedules/${id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ input: { note: "no email at all" } }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(JSON.stringify(body)).toContain("email");
    });

    it("accepts a PUT whose replacement input still satisfies the schema", async () => {
      await seedAgentWithInput();
      const fid = agentId("input-sched");

      const created = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * 1-5",
          input: { email: "test@example.com" },
        }),
      });
      const { id } = (await created.json()) as any;

      const res = await app.request(`/api/schedules/${id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ input: { email: "other@example.com" } }),
      });

      expect(res.status).toBe(200);
    });
  });

  describe("POST /api/agents/:scope/:name/schedules", () => {
    it("creates a schedule for an agent", async () => {
      const fid = agentId("cron-agent");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * 1-5",
          name: "Weekday 9am",
          timezone: "Europe/Paris",
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.cron_expression).toBe("0 9 * * 1-5");
      expect(body.name).toBe("Weekday 9am");
      expect(body.timezone).toBe("Europe/Paris");
      // Schedule runs as the creating member.
      expect(body.userId).toBe(ctx.user.id);
      // EnrichedSchedule — same serializer as GET /schedules/:id (#657).
      expect(body.actor_type).toBe("user");
      expect(body).toHaveProperty("actor_name");
    });

    it("rejects invalid cron expression", async () => {
      const fid = agentId("bad-cron");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "not-valid-cron",
        }),
      });

      expect(res.status).toBe(400);
      expect(((await res.json()) as { code?: string }).code).toBe("invalid_cron_expression");
    });

    it("rejects generation settings unsupported by the overridden model", async () => {
      const fid = agentId("unsupported-generation");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);
      const credential = await seedOrgModelProviderOAuth({
        orgId: ctx.orgId,
        providerId: "codex",
      });
      const model = await seedOrgModel({
        orgId: ctx.orgId,
        configId: credential.configId!,
        modelId: "gpt-5.6-luna",
      });

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * *",
          model_id_override: model.id,
          generation_config_override: { temperature: 0.4 },
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: "invalid_request",
        param: "generation_config_override",
      });
    });

    // The OTHER refusal from the same helper: nothing resolves to a model at
    // all. Its four route-local copies threw with NO `param`; the hoisted
    // `validateGenerationOverride` gives it the same `param` its sibling
    // refusal always carried. That is a deliberate response-shape change —
    // `param` is optional in `ProblemDetail` and no consumer branches on its
    // absence — and these two cases are what pin it on the schedule surfaces.
    it("names the generation_config_override field when no model resolves at all", async () => {
      const fid = agentId("sched-no-model");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * *",
          generation_config_override: { temperature: 0.4 },
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: "invalid_request",
        param: "generation_config_override",
        detail: "A model must be configured before generation settings can be saved",
      });
    });
  });

  describe("connection_overrides shape (per-integration connection SETS)", () => {
    // The wire shape is `Record<integrationId, connectionId[]>`, the run route's
    // (`connectionOverridesSchema`, `lib/launch-schemas.ts`); a nested object or a
    // string where a set belongs is a 400. Its keys must be integrations the
    // fired agent declares, so the round-trips name real own connections.

    it("accepts a connection_overrides map of sets on create and round-trips it", async () => {
      const { agent, integration, ids } = await agentWithConnections("co-create", 2);

      const overrides = { [integration]: ids };
      const res = await app.request(`/api/agents/${agent.id}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * 1-5",
          connection_overrides: overrides,
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.connection_overrides).toEqual(overrides);
    });

    it("rejects a nested object where a set belongs with 400", async () => {
      const fid = agentId("co-nested");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * 1-5",
          connection_overrides: { "@runorg/svc": { primary: "conn_abc123" } },
        }),
      });

      expect(res.status).toBe(400);
    });

    it("updates connection_overrides via PUT and round-trips the map of sets", async () => {
      const { agent, integration, ids } = await agentWithConnections("co-update", 1);
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
        name: "co-sched",
      });

      const overrides = { [integration]: ids };
      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ connection_overrides: overrides }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.connection_overrides).toEqual(overrides);
    });
  });

  describe("PATCH /api/schedules/:id", () => {
    it("updates schedule name and cron", async () => {
      const fid = agentId("upd-agent");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      await publish(fid);
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
        name: "Old Name",
      });

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "New Name", cron_expression: "0 12 * * *" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.name).toBe("New Name");
      expect(body.cron_expression).toBe("0 12 * * *");
      // EnrichedSchedule — same serializer as GET /schedules/:id (#657).
      expect(body.actor_type).toBe("user");
      expect(body).toHaveProperty("actor_name");
    });

    it("stamps an ETag and refuses a stale If-Match with 412, writing nothing", async () => {
      const fid = agentId("etag-agent");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      await publish(fid);
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        name: "Before",
      });
      const patch = (body: Record<string, unknown>, ifMatch?: string) =>
        app.request(`/api/schedules/${schedule.id}`, {
          method: "PATCH",
          headers: {
            ...authHeaders(ctx),
            "Content-Type": "application/json",
            ...(ifMatch ? { "If-Match": ifMatch } : {}),
          },
          body: JSON.stringify(body),
        });

      // A row whose clock is ahead also models two writes within one ETag millisecond.
      const ahead = new Date(Date.now() + 60_000);
      await db.update(schedules).set({ updatedAt: ahead }).where(eq(schedules.id, schedule.id));
      const read = await app.request(`/api/schedules/${schedule.id}`, {
        headers: authHeaders(ctx),
      });
      const etag = read.headers.get("ETag")!;
      expect(etag).toMatch(/^"\d+"$/);

      const first = await patch({ name: "First" }, etag);
      expect(first.status).toBe(200);
      const next = first.headers.get("ETag")!;
      expect(Number(JSON.parse(next))).toBeGreaterThan(Number(JSON.parse(etag)));

      // The tag the first write consumed is stale now.
      const stale = await patch({ name: "Second" }, etag);
      expect(stale.status).toBe(412);
      expect(stale.headers.get("ETag")).toBe(next);
      expect(
        (
          (await (
            await app.request(`/api/schedules/${schedule.id}`, { headers: authHeaders(ctx) })
          ).json()) as { name: string }
        ).name,
      ).toBe("First");

      expect((await patch({ name: "Second" }, next)).status).toBe(200);
      // Without the header, last write wins as before.
      expect((await patch({ name: "Third" })).status).toBe(200);
    });

    it("merges (RFC 7396): an absent field is kept, `null` clears a nullable one", async () => {
      const { agent, integration, ids } = await agentWithConnections("merge-agent", 1);
      // Disabled: armed, clearing the set would leave the actor's one connection unnamed (409).
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        name: "Kept",
        enabled: false,
      });
      const patch = (body: Record<string, unknown>) =>
        app.request(`/api/schedules/${schedule.id}`, {
          method: "PATCH",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

      const overrides = { [integration]: ids };
      expect((await patch({ connection_overrides: overrides })).status).toBe(200);
      const cleared = await patch({ connection_overrides: null });
      expect(cleared.status).toBe(200);
      const body = (await cleared.json()) as any;
      expect(body.connection_overrides ?? null).toBeNull();
      expect(body.name).toBe("Kept");
    });

    it("is not served on PUT", async () => {
      const agent = await seedAgent({
        id: agentId("put-agent"),
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
      });
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
      });
      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "PUT",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "x" }),
      });
      expect([404, 405]).toContain(res.status);
    });

    it("reconciles the generation override when the model changes", async () => {
      const fid = agentId("reconcile-generation");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      await publish(fid);
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        generationConfigOverride: { temperature: 0.7 },
      });
      const credential = await seedOrgModelProviderOAuth({
        orgId: ctx.orgId,
        providerId: "codex",
      });
      const model = await seedOrgModel({
        orgId: ctx.orgId,
        configId: credential.configId!,
        modelId: "gpt-5.6-luna",
      });

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ model_id_override: model.id }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ generation_config_override: {} });
    });

    // Update half of the same pin — see the create-route case above.
    it("names the generation_config_override field when no model resolves at all", async () => {
      const fid = agentId("sched-update-no-model");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      await publish(fid);
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
      });

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ generation_config_override: { temperature: 0.4 } }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: "invalid_request",
        param: "generation_config_override",
        detail: "A model must be configured before generation settings can be saved",
      });
    });
  });

  describe("audit trail", () => {
    async function scheduleAudits(scheduleId: string) {
      return db
        .select({
          action: auditEvents.action,
          before: auditEvents.before,
          after: auditEvents.after,
        })
        .from(auditEvents)
        .where(eq(auditEvents.resourceId, scheduleId))
        .orderBy(asc(auditEvents.id));
    }

    it("schedule.created records the overrides the row was frozen with", async () => {
      const { agent, integration, ids } = await agentWithConnections("audit-create", 1);
      const res = await app.request(`/api/agents/${agent.id}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * *",
          connection_overrides: { [integration]: ids },
          name: "Morning digest",
        }),
      });
      expect(res.status).toBe(201);
      const { id } = (await res.json()) as { id: string };

      const [created] = await scheduleAudits(id);
      expect(created!.action).toBe("schedule.created");
      expect(created!.after).toMatchObject({
        packageId: agent.id,
        cronExpression: "0 9 * * *",
        connectionOverrides: { [integration]: ids },
        name: "Morning digest",
        modelIdOverride: null,
        dependencyOverrides: null,
        actorType: "user",
        actorId: ctx.user.id,
      });
    });

    it("schedule.updated records the override reset an actor change implies", async () => {
      const { agent, integration, ids } = await agentWithConnections("audit-actor", 1);
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        connectionOverrides: { [integration]: ids },
      });
      const other = await createTestUser();
      await addOrgMember(ctx.orgId, other.id, "member");

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ actor: { userId: other.id } }),
      });
      expect(res.status).toBe(200);

      const [updated] = await scheduleAudits(schedule.id);
      expect(updated).toEqual({
        action: "schedule.updated",
        before: { connectionOverrides: { [integration]: ids }, actorId: ctx.user.id },
        after: { connectionOverrides: null, actorId: other.id },
      });
    });
  });

  describe("actor selection (#738)", () => {
    it("creates a schedule pinned to another org member", async () => {
      const fid = agentId("actor-member");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);
      const other = await createTestUser();
      await addOrgMember(ctx.orgId, other.id, "member");

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * *",
          actor: { userId: other.id },
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.userId).toBe(other.id);
      expect(body.endUserId).toBeNull();
      expect(body.actor_type).toBe("user");
    });

    it("creates a schedule pinned to an end-user", async () => {
      const fid = agentId("actor-eu");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);
      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        externalId: `ext-${Date.now()}`,
        name: "End User",
      });

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * *",
          actor: { endUserId: eu.id },
        }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.endUserId).toBe(eu.id);
      expect(body.userId).toBeNull();
      expect(body.actor_type).toBe("end_user");
    });

    it("defaults the actor to the caller when omitted", async () => {
      const fid = agentId("actor-default");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ cron_expression: "0 9 * * *" }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.userId).toBe(ctx.user.id);
    });

    it("rejects a userId that is not an org member", async () => {
      const fid = agentId("actor-foreign");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);
      const stranger = await createTestUser();

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * *",
          actor: { userId: stranger.id },
        }),
      });

      expect(res.status).toBe(400);
    });

    it("rejects an unknown endUserId with 400 (not 404)", async () => {
      const fid = agentId("actor-bad-eu");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * *",
          actor: { endUserId: "eu_does_not_exist" },
        }),
      });

      expect(res.status).toBe(400);
    });

    it("rejects an empty actor object with 400", async () => {
      const fid = agentId("actor-empty");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ cron_expression: "0 9 * * *", actor: {} }),
      });

      expect(res.status).toBe(400);
    });

    it("keeps connection_overrides when the actor is unchanged on update", async () => {
      const fid = agentId("actor-same");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      await publish(fid);
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
        connectionOverrides: { "@acme/slack": ["conn_keep"] },
      });

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        // Same actor as the existing one → not a change → overrides preserved.
        body: JSON.stringify({ actor: { userId: ctx.user.id } }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.userId).toBe(ctx.user.id);
      expect(body.connection_overrides).toEqual({ "@acme/slack": ["conn_keep"] });
    });

    it("rejects both userId and endUserId together", async () => {
      const fid = agentId("actor-both");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * *",
          actor: { userId: ctx.user.id, endUserId: "eu_x" },
        }),
      });

      expect(res.status).toBe(400);
    });

    it("refuses an unknown actor key", async () => {
      const fid = agentId("actor-unknown-key");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({
          cron_expression: "0 9 * * *",
          actor: { userId: ctx.user.id, nope: "x" },
        }),
      });

      expect(res.status).toBe(400);
    });

    it("re-points the actor on update and resets connection_overrides", async () => {
      const fid = agentId("actor-upd");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      await publish(fid);
      const other = await createTestUser();
      await addOrgMember(ctx.orgId, other.id, "member");
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
        connectionOverrides: { "@acme/slack": ["conn_old"] },
      });

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ actor: { userId: other.id } }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.userId).toBe(other.id);
      expect(body.connection_overrides).toBeNull();
    });

    it("leaves the actor untouched when update omits it", async () => {
      const fid = agentId("actor-keep");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      await publish(fid);
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
      });

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.userId).toBe(ctx.user.id);
    });

    // A schedule running as another member lends that member's connections to every run: naming
    // such an actor, and any later write to such a schedule, is an org owner/admin act.
    // `schedules:write` covers schedules running as yourself or as an end user.
    describe("who may name another member", () => {
      let fid: string;
      let other: string;

      beforeEach(async () => {
        fid = agentId("actor-authority");
        await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
        await publish(fid);
        const user = await createTestUser();
        await addOrgMember(ctx.orgId, user.id, "member");
        other = user.id;
      });

      function create(caller: TestContext, actor?: Record<string, string>) {
        return app.request(`/api/agents/${fid}/schedules`, {
          method: "POST",
          headers: { ...authHeaders(caller), "Content-Type": "application/json" },
          body: JSON.stringify({ cron_expression: "0 9 * * *", ...(actor ? { actor } : {}) }),
        });
      }

      function patch(caller: TestContext, id: string, body: Record<string, unknown>) {
        return app.request(`/api/schedules/${id}`, {
          method: "PATCH",
          headers: { ...authHeaders(caller), "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      }

      it("refuses a builder naming another member, and writes nothing", async () => {
        const builder = await memberContext(ctx, "member", "builder");
        const res = await create(builder, { userId: other });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: "forbidden", param: "actor" });
        const list = await app.request(`/api/schedules`, { headers: authHeaders(ctx) });
        expect(((await list.json()) as { data: unknown[] }).data).toHaveLength(0);
      });

      it("lets a builder name themselves", async () => {
        const builder = await memberContext(ctx, "member", "builder");
        expect((await create(builder, { userId: builder.user.id })).status).toBe(201);
      });

      describe("an end-user actor", () => {
        let eu: string;

        beforeEach(async () => {
          const endUser = await seedEndUser({
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            externalId: `ext-${crypto.randomUUID()}`,
          });
          eu = endUser.id;
        });

        async function scheduleRunningAsEndUser(): Promise<string> {
          const created = await create(ctx, { endUserId: eu });
          expect(created.status).toBe(201);
          return ((await created.json()) as { id: string }).id;
        }

        // A builder holds no `api-keys:*`, so no way to borrow an end-user: a schedule must not be one.
        it("refuses a builder naming an end user, and writes nothing", async () => {
          const builder = await memberContext(ctx, "member", "builder");
          const res = await create(builder, { endUserId: eu });
          expect(res.status).toBe(403);
          expect(await res.json()).toMatchObject({ code: "forbidden", param: "actor" });
          const list = await app.request(`/api/schedules`, { headers: authHeaders(ctx) });
          expect(((await list.json()) as { data: unknown[] }).data).toHaveLength(0);
        });

        it("refuses a builder every write to a schedule running as an end user", async () => {
          const builder = await memberContext(ctx, "member", "builder");
          const id = await scheduleRunningAsEndUser();

          for (const body of [
            { name: "Renamed" },
            { enabled: false },
            { actor: { endUserId: eu } },
            { actor: { userId: builder.user.id } },
          ]) {
            const res = await patch(builder, id, body);
            expect(`${JSON.stringify(body)}: ${res.status}`).toBe(`${JSON.stringify(body)}: 403`);
          }
          expect((await remove(builder, id)).status).toBe(403);

          const read = await app.request(`/api/schedules/${id}`, { headers: authHeaders(ctx) });
          expect(await read.json()).toMatchObject({ name: null, enabled: true, endUserId: eu });
        });

        it("refuses a builder moving their own schedule to an end user", async () => {
          const builder = await memberContext(ctx, "member", "builder");
          const created = await create(builder);
          const { id } = (await created.json()) as { id: string };
          const moved = await patch(builder, id, { actor: { endUserId: eu } });
          expect(moved.status).toBe(403);
          expect(await moved.json()).toMatchObject({ code: "forbidden", param: "actor" });
        });

        // Borrowing an end user is what an API key does with `Appstrate-User`: whoever may mint
        // one gets the same answer on their session.
        it("keys the session door on api-keys:create, not on the role's name", async () => {
          const writes = ["schedules:read", "schedules:write", "schedules:delete", "agents:run"];
          const without = await memberHolding(ctx, writes);
          expect((await create(without, { endUserId: eu })).status).toBe(403);

          for (const caller of [
            await memberHolding(ctx, [...writes, "api-keys:create"]),
            await memberContext(ctx, "member", "admin"),
            await memberContext(ctx, "admin"),
          ]) {
            const created = await create(caller, { endUserId: eu });
            expect(created.status).toBe(201);
            const { id } = (await created.json()) as { id: string };
            expect((await patch(caller, id, { name: "Renamed" })).status).toBe(200);
            expect((await remove(caller, id)).status).toBe(204);
          }
        });

        it("lets an API key name one, patch and delete the schedule", async () => {
          const key = await seedApiKey({
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            createdBy: ctx.user.id,
            scopes: ["schedules:read", "schedules:write", "schedules:delete"],
          });
          const keyHeaders = {
            Authorization: `Bearer ${key.rawKey}`,
            "Content-Type": "application/json",
          };
          const body = JSON.stringify({ cron_expression: "0 9 * * *", actor: { endUserId: eu } });

          const named = await app.request(`/api/agents/${fid}/schedules`, {
            method: "POST",
            headers: keyHeaders,
            body,
          });
          expect(named.status).toBe(201);
          const { id } = (await named.json()) as { id: string };

          const patched = await app.request(`/api/schedules/${id}`, {
            method: "PATCH",
            headers: keyHeaders,
            body: JSON.stringify({ name: "Renamed" }),
          });
          expect(patched.status).toBe(200);

          // Acting for the end user it holds only what an end user can: no `schedules:*`.
          const asEndUser = { ...keyHeaders, "Appstrate-User": eu };
          const created = await app.request(`/api/agents/${fid}/schedules`, {
            method: "POST",
            headers: asEndUser,
            body,
          });
          expect(created.status).toBe(403);
          const listed = await app.request("/api/schedules", { headers: asEndUser });
          expect(listed.status).toBe(403);

          const deleted = await app.request(`/api/schedules/${id}`, {
            method: "DELETE",
            headers: keyHeaders,
          });
          expect(deleted.status).toBe(204);
        });
      });

      it("lets an org admin name another member", async () => {
        const admin = await memberContext(ctx, "admin");
        const res = await create(admin, { userId: other });
        expect(res.status).toBe(201);
        expect(((await res.json()) as { userId: string }).userId).toBe(other);
      });

      function remove(caller: TestContext, id: string) {
        return app.request(`/api/schedules/${id}`, {
          method: "DELETE",
          headers: authHeaders(caller),
        });
      }

      async function scheduleRunningAsOther(): Promise<string> {
        const created = await create(ctx, { userId: other });
        expect(created.status).toBe(201);
        return ((await created.json()) as { id: string }).id;
      }

      it("refuses a builder every write to a schedule running as another member", async () => {
        const builder = await memberContext(ctx, "member", "builder");
        const id = await scheduleRunningAsOther();

        for (const body of [
          { name: "Renamed" },
          { enabled: false },
          // Re-sending the stored actor, or taking the schedule over, is a write like any other.
          { actor: { userId: other } },
          { actor: { userId: builder.user.id } },
        ]) {
          const res = await patch(builder, id, body);
          expect(`${JSON.stringify(body)}: ${res.status}`).toBe(`${JSON.stringify(body)}: 403`);
          expect(await res.json()).toMatchObject({ code: "forbidden" });
        }
        expect((await remove(builder, id)).status).toBe(403);

        const read = await app.request(`/api/schedules/${id}`, { headers: authHeaders(ctx) });
        expect(await read.json()).toMatchObject({ name: null, enabled: true, userId: other });
      });

      it("lets an org admin edit, disable and delete it", async () => {
        const admin = await memberContext(ctx, "admin");
        const id = await scheduleRunningAsOther();

        expect((await patch(admin, id, { name: "Renamed" })).status).toBe(200);
        expect((await patch(admin, id, { enabled: false })).status).toBe(200);
        expect((await remove(admin, id)).status).toBe(204);
      });

      // An owner's API key is a delegate, not the owner: it must not lend itself another member's reach.
      it("refuses an owner's API key naming or writing another member's schedule", async () => {
        const key = await seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          scopes: ["schedules:read", "schedules:write", "schedules:delete"],
        });
        const keyHeaders = {
          Authorization: `Bearer ${key.rawKey}`,
          "Content-Type": "application/json",
        };
        const id = await scheduleRunningAsOther();

        const named = await app.request(`/api/agents/${fid}/schedules`, {
          method: "POST",
          headers: keyHeaders,
          body: JSON.stringify({ cron_expression: "0 9 * * *", actor: { userId: other } }),
        });
        expect(named.status).toBe(403);
        expect(await named.json()).toMatchObject({ code: "forbidden", param: "actor" });

        const patched = await app.request(`/api/schedules/${id}`, {
          method: "PATCH",
          headers: keyHeaders,
          body: JSON.stringify({ name: "Renamed" }),
        });
        expect(patched.status).toBe(403);
        const deleted = await app.request(`/api/schedules/${id}`, {
          method: "DELETE",
          headers: keyHeaders,
        });
        expect(deleted.status).toBe(403);

        // Its creator's own schedules stay writable through it.
        const own = await app.request(`/api/agents/${fid}/schedules`, {
          method: "POST",
          headers: keyHeaders,
          body: JSON.stringify({ cron_expression: "0 9 * * *" }),
        });
        expect(own.status).toBe(201);
      });

      it("lets a builder write their own schedule, and refuses moving it to another member", async () => {
        const builder = await memberContext(ctx, "member", "builder");
        const created = await create(builder);
        expect(created.status).toBe(201);
        const { id } = (await created.json()) as { id: string };

        expect((await patch(builder, id, { name: "Renamed" })).status).toBe(200);
        const moved = await patch(builder, id, { actor: { userId: other } });
        expect(moved.status).toBe(403);
        expect(await moved.json()).toMatchObject({ code: "forbidden", param: "actor" });
        expect((await remove(builder, id)).status).toBe(204);
      });
    });
  });

  describe("DELETE /api/schedules/:id", () => {
    it("deletes a schedule", async () => {
      const fid = agentId("del-agent");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
      });

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "DELETE",
        headers: authHeaders(ctx),
      });

      expect(res.status).toBe(204);
    });
  });

  describe("GET /api/schedules/:id", () => {
    it("returns a single schedule by id", async () => {
      const fid = agentId("get-sched");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
        name: "Hourly Run",
      });

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        headers: authHeaders(ctx),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.id).toBe(schedule.id);
      expect(body.name).toBe("Hourly Run");
      expect(body.actor_type).toBe("user");
    });

    it("returns 404 for unknown schedule id", async () => {
      const res = await app.request("/api/schedules/sched_nonexistent", {
        headers: authHeaders(ctx),
      });
      expect(res.status).toBe(404);
      // Pinned text: the read and write routes share one 404 through
      // `loadScheduleOr404`, and this is the wording all three answer.
      const body = (await res.json()) as { detail: string };
      expect(body.detail).toBe("Schedule 'sched_nonexistent' not found");
    });

    it("returns 404 for schedule belonging to another org", async () => {
      const otherCtx = await createTestContext();
      const fid = `@${otherCtx.org.slug}/other-agent`;
      const agent = await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: otherCtx.orgId,
      });
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: otherCtx.orgId,
        spaceId: otherCtx.defaultSpaceId,
        userId: otherCtx.user.id,
        cronExpression: "0 * * * *",
      });

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        headers: authHeaders(ctx),
      });
      expect(res.status).toBe(404);
    });
  });

  describe("GET /api/schedules/:id/runs", () => {
    it("filters the full schedule history before pagination and counting", async () => {
      const agent = await seedAgent({ id: agentId("filtered-history"), orgId: ctx.orgId });
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
      });
      const base = {
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        scheduleId: schedule.id,
      };
      await seedRun({ ...base, status: "failed", error: "invoice mismatch" });
      await seedRun({ ...base, status: "timeout", error: "invoice timeout" });
      await seedRun({ ...base, status: "success" });
      await seedRun({
        ...base,
        scheduleId: null,
        status: "failed",
        error: "invoice other schedule",
      });
      const response = await app.request(
        `/api/schedules/${schedule.id}/runs?status=failed,timeout&q=invoice&limit=1`,
        { headers: authHeaders(ctx) },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        data: { scheduleId: string; status: string }[];
        total: number;
        hasMore: boolean;
      };
      expect(body.total).toBe(2);
      expect(body.data).toHaveLength(1);
      expect(body.hasMore).toBe(true);
      expect(body.data[0]!.scheduleId).toBe(schedule.id);
      expect(["failed", "timeout"]).toContain(body.data[0]!.status);
    });

    it("rejects malformed filters", async () => {
      for (const query of ["status=made-up", `q=${"x".repeat(201)}`]) {
        const response = await app.request(`/api/schedules/unused/runs?${query}`, {
          headers: authHeaders(ctx),
        });
        expect(response.status).toBe(400);
      }
    });

    it("returns runs for a schedule", async () => {
      const fid = agentId("exec-sched");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
      });

      // Seed a run linked to this schedule
      await seedRun({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        scheduleId: schedule.id,
        status: "success",
      });

      const res = await app.request(`/api/schedules/${schedule.id}/runs`, {
        headers: authHeaders(ctx),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.data).toBeArray();
      expect(body.data.length).toBeGreaterThanOrEqual(1);
      expect(body.data[0].scheduleId).toBe(schedule.id);
      expect(body.total).toBeGreaterThanOrEqual(1);
    });

    it("returns empty array when no runs exist", async () => {
      const fid = agentId("empty-exec");
      const agent = await seedAgent({ id: fid, homeSpaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
      });

      const res = await app.request(`/api/schedules/${schedule.id}/runs`, {
        headers: authHeaders(ctx),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.data).toBeArray();
      expect(body.data).toHaveLength(0);
      expect(body.total).toBe(0);
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  // The manifest a schedule is validated against
  // ───────────────────────────────────────────────────────────────────────

  /**
   * A schedule fires `resolveAgentRunVersion(agent, version_override)`, and
   * with no override that means the PUBLISHED version — never the editor's
   * working copy. `getPackage()` hands the routes `packages.draft_manifest`,
   * so the write routes used to validate a definition the schedule will never
   * execute; every disagreement between the two became a 201 followed by a
   * permanent, silent failure at every tick.
   *
   * The fixtures here deliberately make draft and published DISAGREE. Without
   * that they are byte-identical and the assertions below pass whichever
   * manifest the route happens to read.
   */
  describe("validates against the manifest it will fire, not the draft", () => {
    const REQUIRES_EMAIL = {
      type: "object",
      properties: { email: { type: "string" } },
      required: ["email"],
    };
    const REQUIRES_NOTHING = {
      type: "object",
      properties: { note: { type: "string" } },
    };
    const FILE_FIELD = {
      type: "object",
      properties: {
        doc: { type: "string", format: "uri", contentMediaType: "application/pdf" },
      },
    };

    function manifest(id: string, inputSchema: Record<string, unknown>) {
      return {
        name: id,
        version: "1.0.0",
        type: "agent",
        description: "Divergence fixture",
        input: { schema: inputSchema },
      };
    }

    async function diverge(
      name: string,
      published: Record<string, unknown>,
      draft: Record<string, unknown>,
    ) {
      const fid = agentId(name);
      await seedDivergedAgent({
        id: fid,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        published: manifest(fid, published),
        draft: manifest(fid, draft),
      });
      return fid;
    }

    function post(fid: string, body: Record<string, unknown>) {
      return app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ cron_expression: "0 9 * * *", ...body }),
      });
    }

    it("refuses input the PUBLISHED schema rejects, even when the draft accepts it", async () => {
      const fid = await diverge("pub-strict", REQUIRES_EMAIL, REQUIRES_NOTHING);

      const res = await post(fid, { input: { note: "hi" } });

      // Pre-fix this was 201, and then `failSchedule` on every single tick.
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(JSON.stringify(body)).toContain("email");
    });

    it("accepts input the PUBLISHED schema allows, even when the draft rejects it", async () => {
      const fid = await diverge("draft-strict", REQUIRES_NOTHING, REQUIRES_EMAIL);

      const res = await post(fid, { input: { note: "hi" } });

      expect(res.status).toBe(201);
    });

    it("honours version_override when choosing which manifest to validate", async () => {
      const fid = await diverge("override-draft", REQUIRES_EMAIL, REQUIRES_NOTHING);

      // Pinned to the working copy, which does not require `email`.
      const pinned = await post(fid, { version_override: "draft", input: { note: "hi" } });
      expect(pinned.status).toBe(201);

      // …and the same body against the default (published) selector is refused.
      const inherited = await post(fid, { input: { note: "hi" } });
      expect(inherited.status).toBe(400);
    });

    it("refuses an agent whose PUBLISHED schema has a file field", async () => {
      const fid = await diverge("pub-file", FILE_FIELD, REQUIRES_NOTHING);

      const res = await post(fid, {});

      // The refusal this route exists for, applied to the manifest that runs.
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.detail).toContain("file inputs");
    });

    it("404s a never-published agent at the write, exactly as POST …/run does", async () => {
      const fid = agentId("never-published");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, fid);

      const res = await post(fid, {});

      // Pre-fix: 201, then a 404 `no_published_version` on every fire — a
      // schedule that could never run, with the 201 as its only receipt.
      expect(res.status).toBe(404);
      const body = (await res.json()) as any;
      expect(body.code).toBe("no_published_version");

      // …while pinning the working copy explicitly is still legal: the refusal
      // is about the DEFAULT selector, not about drafts.
      const pinned = await post(fid, { version_override: "draft" });
      expect(pinned.status).toBe(201);
    });

    it("declares that 404 in the OpenAPI spec — on BOTH write operations", () => {
      // The spec is the published contract for these endpoints; a status only
      // the implementation knows about is a client that cannot handle it.
      //
      // Iterated, not hard-coded to the create path. The gate applies to both
      // writes (`assertScheduleTargetValid` runs on POST and PUT alike), and the
      // first version of this test read `.post` alone — so `PUT` kept declaring
      // the generic `NotFound` while answering `no_published_version`, and this
      // test reported green over exactly the gap it was written to close.
      const paths = schedulesPaths as Record<string, any>;
      const writes: Array<[string, any]> = [
        [
          "POST /api/agents/{scope}/{name}/schedules",
          paths["/api/agents/{scope}/{name}/schedules"].post,
        ],
        ["PATCH /api/schedules/{id}", paths["/api/schedules/{id}"].patch],
      ];

      // Positive control: two operations, both real. A typo in either key would
      // otherwise make this loop assert nothing.
      expect(writes.every(([, op]) => op !== undefined)).toBe(true);

      for (const [label, op] of writes) {
        expect(Object.keys(op.responses), label).toContain("404");
        // The SAME component on both, which is what stops them drifting apart
        // again.
        expect(op.responses["404"].$ref, label).toBe("#/components/responses/NoPublishedVersion");
        // …and the cause the invalid-timezone refusal answers with, which POST
        // never declared either.
        expect(op.responses["400"].description, label).toContain("timezone");
      }

      // Where the two writes legitimately DIFFER. Creating a schedule is an
      // execution decision and mounts `requireActiveAgent()`, so its 404 has
      // two more causes; `PATCH /api/schedules/{id}` takes a schedule id, mounts
      // no agent lookup at all, and must not claim refusals it cannot raise —
      // that is the CONTROL half of this assertion.
      //
      // A sibling `description` REPLACES the component's in every renderer, so
      // each has to be complete: it must still name the publish cause it is
      // overriding, or the contract loses it on this operation.
      const createDescription = writes[0]![1].responses["404"].description as string;
      expect(createDescription).toContain("no_published_version");
      expect(createDescription).toContain("agent_not_found");
      expect(createDescription).toContain("agent_not_active_in_space");
      const patchDescription = writes[1]![1].responses["404"].description as string;
      expect(patchDescription).toContain("no_published_version");
      expect(patchDescription).not.toContain("agent_not_found");
      expect(patchDescription).not.toContain("agent_not_active_in_space");

      // The component the two `$ref`s resolve to actually names the code…
      expect(responses.NoPublishedVersion.description).toContain("no_published_version");
      // …and PATCH names its OWN dominant 404, which is not the publish cause at
      // all: `loadScheduleOr404` runs before any manifest resolution, so an
      // unknown schedule id is what most PATCH 404s are.
      expect(patchDescription).toContain("schedule id");
    });

    it("applies the same manifest choice on PUT", async () => {
      const fid = await diverge("put-pub-strict", REQUIRES_EMAIL, REQUIRES_NOTHING);

      const created = await post(fid, { input: { email: "a@example.com" } });
      expect(created.status).toBe(201);
      const scheduleId = ((await created.json()) as any).id as string;

      const res = await app.request(`/api/schedules/${scheduleId}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ input: { note: "hi" } }),
      });

      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain("email");
    });

    /**
     * The gate resolves the manifest the schedule will FIRE, so on a
     * never-published agent it 404s. Rows like that exist — POST accepted them
     * before the gate did — and a patch that cannot change what the schedule
     * fires must stay applicable to them, or the only remaining way to stop a
     * misfiring legacy schedule is to delete it (DELETE never resolved a
     * manifest and still answers 204).
     */
    describe("a legacy schedule on a never-published agent", () => {
      async function seedLegacy(name: string): Promise<string> {
        const fid = agentId(name);
        const agent = await seedAgent({
          id: fid,
          homeSpaceId: ctx.defaultSpaceId,
          orgId: ctx.orgId,
          createdBy: ctx.user.id,
        });
        await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, fid);
        const schedule = await seedSchedule({
          packageId: agent.id,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          cronExpression: "0 * * * *",
          name: "Legacy",
        });
        return schedule.id;
      }

      function put(scheduleId: string, body: Record<string, unknown>) {
        return app.request(`/api/schedules/${scheduleId}`, {
          method: "PATCH",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      }

      it("can still be disabled", async () => {
        const scheduleId = await seedLegacy("legacy-disable");

        const res = await put(scheduleId, { enabled: false });

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ enabled: false, disabled_reason: null });
      });

      it("can still be renamed and rescheduled", async () => {
        const scheduleId = await seedLegacy("legacy-rename");

        const res = await put(scheduleId, { name: "Renamed", cron_expression: "0 6 * * *" });

        expect(res.status).toBe(200);
      });

      it("still 404s when the patch moves what it would fire", async () => {
        const scheduleId = await seedLegacy("legacy-input");

        // `input` feeds the manifest decision, so this patch has to prove the
        // target is firable — and it is not.
        const res = await put(scheduleId, { input: { note: "hi" } });

        expect(res.status).toBe(404);
        expect(((await res.json()) as any).code).toBe("no_published_version");
      });

      it("404s when it is turned back on", async () => {
        const scheduleId = await seedLegacy("legacy-enable");
        await put(scheduleId, { enabled: false });

        const res = await put(scheduleId, { enabled: true });

        expect(await res.json()).toMatchObject({ status: 404, code: "no_published_version" });
      });
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  // timezone
  // ───────────────────────────────────────────────────────────────────────

  /**
   * An unknown IANA zone is silent all the way down: `CronExpressionParser`
   * accepts it and only `.next()` throws, which `computeNextRun` swallows into
   * `null` and BullMQ's `getNextMillis` swallows into `undefined` — so the row
   * is written with `next_run_at = NULL` and NO repeat job is registered. The
   * API answered `201 { enabled: true }` for a schedule that could never fire:
   * no log line, no failed run, no `failSchedule`.
   */
  describe("timezone is refused at the write", () => {
    it("rejects an unknown zone with 400 on create", async () => {
      const fid = agentId("tz-create");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ cron_expression: "0 9 * * *", timezone: "Europe/Pariss" }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.code).toBe("invalid_timezone");
      expect(body.param).toBe("timezone");
    });

    it("accepts a real zone and actually schedules it (control)", async () => {
      const fid = agentId("tz-ok");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ cron_expression: "0 9 * * *", timezone: "Europe/Paris" }),
      });

      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      // The assertion that separates "accepted" from "will actually fire" —
      // the rejected zone above is exactly the case that lands a NULL here.
      expect(body.next_run_at).not.toBeNull();
    });

    it("rejects an unknown zone with 400 on update", async () => {
      const fid = agentId("tz-update");
      const agent = await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);
      const schedule = await seedSchedule({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        cronExpression: "0 * * * *",
      });

      const res = await app.request(`/api/schedules/${schedule.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ timezone: "Not/AZone" }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.param).toBe("timezone");
    });

    it("still blames cron_expression for a bad expression (control)", async () => {
      const fid = agentId("tz-bad-cron");
      await seedAgent({
        id: fid,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      });
      await publish(fid);

      const res = await app.request(`/api/agents/${fid}/schedules`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ cron_expression: "not-valid-cron", timezone: "Europe/Paris" }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.param).toBe("cron_expression");
    });
  });

  describe("Authentication", () => {
    it("returns 401 without auth", async () => {
      const res = await app.request("/api/schedules");
      expect(res.status).toBe(401);
    });
  });
});
