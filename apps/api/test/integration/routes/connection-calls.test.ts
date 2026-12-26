// SPDX-License-Identifier: Apache-2.0

/**
 * The two reads of the credential proxy's call journal.
 *
 *   - `GET /api/me/connections/{connectionId}/calls`: the owner reads every call made with their
 *     connection, whoever made it; anyone else gets a 404; a delegated credential is capped by
 *     `integrations:read` and confined to its binding.
 *   - `GET /api/integrations/calls`: a holder of `integrations:configure` reads every call made in
 *     the request space, and never another space's or another organization's.
 *
 * Both take the same keyset pagination; the space door adds its filters and the names of what a row
 * points at. Their rows come from `recordConnectionCalls`,
 * the journal's single writer: its own cases close the file. A call toward an integration that
 * binds no connection is journaled with `connection_id` NULL: the space door lists it, no owner
 * door can.
 *
 * The connection lists read the same journal for each connection's last use (`lastUsedAt`): the
 * account list for every row (the caller owns them all), the space list for the rows a journal
 * reader may see (their owner, a holder of `integrations:configure` in the space), with no key for
 * anyone else.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { connectionCalls, packages } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  memberHolding,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedApiKey, seedEndUser, seedPackage, seedRun, seedSpace } from "../../helpers/seed.ts";
import { walkLinkPages } from "../../helpers/pagination.ts";
import { seedIntegrationConnection } from "../../helpers/run-connection-fixtures.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import {
  recordConnectionCalls,
  type ConnectionCall,
} from "../../../src/services/credential-proxy/call-journal.ts";
import type {
  ConnectionCallView,
  SpaceConnectionCallView,
} from "../../../src/services/connection-calls.ts";

const app = getTestApp();

const CRM = "@calls/crm";
const MAIL = "@calls/mail";
const SPACE_DOOR = "/api/integrations/calls";

interface Page {
  object: "list";
  /** The owner's door sends the rows without the names a governor reads. */
  data: (ConnectionCallView & Partial<SpaceConnectionCallView>)[];
  hasMore: boolean;
}

/** A start well before the recording time, so `called_at` cannot pass for `createdAt`. */
const CALLED_AT = new Date("2026-01-02T03:04:05.000Z");

describe("connection call journal routes", () => {
  /** The org owner: holds `integrations:configure` in every team space. */
  let ctx: TestContext;
  /** A plain member: `operator` in the open default space, so no `configure`. */
  let colleague: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "calls" });
    colleague = await memberContext(ctx, "member");
    for (const id of [CRM, MAIL]) {
      await seedPackage({ id, orgId: ctx.orgId, type: "integration", source: "local" });
    }
  });

  /** One call made by the owner in the default space, unless `overrides` say otherwise. */
  function call(
    connectionId: string | null,
    overrides: Partial<ConnectionCall> = {},
  ): ConnectionCall {
    return {
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      connectionId,
      integrationId: CRM,
      actor: { type: "user", id: ctx.user.id },
      apiKeyId: null,
      authMethod: "session",
      runId: null,
      chatSessionId: null,
      method: "GET",
      host: "api.example.com",
      outcome: "200",
      durationMs: 12,
      requestId: "req_1",
      calledAt: CALLED_AT,
      ...overrides,
    };
  }

  /** Journal one call, as {@link call} builds it. */
  async function record(
    connectionId: string | null,
    overrides: Partial<ConnectionCall> = {},
  ): Promise<void> {
    await recordConnectionCalls([call(connectionId, overrides)]);
  }

  async function page(path: string, headers: Record<string, string> = authHeaders(ctx)) {
    const res = await app.request(path, { headers });
    expect(res.status).toBe(200);
    return (await res.json()) as Page;
  }

  const ownDoor = (connectionId: string) => `/api/me/connections/${connectionId}/calls`;

  // ─── Owner door ─────────────────────────────────────────

  describe("GET /api/me/connections/:connectionId/calls", () => {
    it("lists every call made with the caller's connection, whoever made it, newest first", async () => {
      const connectionId = await seedIntegrationConnection(ctx, CRM);
      await record(connectionId);
      await record(connectionId, {
        actor: { type: "user", id: colleague.user.id },
        apiKeyId: "key_1",
        authMethod: "api_key",
        runId: "run_1",
        toolCallId: "toolu_1",
        method: "POST",
        outcome: "unauthorized_target",
        requestId: "req_2",
      });

      const body = await page(ownDoor(connectionId));

      expect(body.hasMore).toBe(false);
      expect(body.data.map((call) => call.actor_id)).toEqual([colleague.user.id, ctx.user.id]);
      expect(body.data[0]).toEqual({
        id: expect.any(Number),
        createdAt: expect.any(String),
        spaceId: ctx.defaultSpaceId,
        connection_id: connectionId,
        integration_package_id: CRM,
        owner_type: "user",
        owner_id: ctx.user.id,
        actor_type: "user",
        actor_id: colleague.user.id,
        apiKeyId: "key_1",
        auth_method: "api_key",
        runId: "run_1",
        chat_session_id: null,
        method: "POST",
        host: "api.example.com",
        outcome: "unauthorized_target",
        duration_ms: 12,
        mcp_method: null,
        tool_name: null,
        tool_error: null,
        tool_call_id: "toolu_1",
        request_id: "req_2",
        called_at: CALLED_AT.toISOString(),
        call_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      });
    });

    it("names the tool of an MCP exchange and whether it failed, apart from the outcome", async () => {
      const connectionId = await seedIntegrationConnection(ctx, CRM);
      await record(connectionId, { mcp: { method: "tools/list" } });
      await record(connectionId, {
        mcp: { method: "tools/call", tool: { name: "search", error: true } },
      });
      await record(connectionId, {
        outcome: "upstream_timeout",
        mcp: { method: "tools/call", tool: { name: "search", error: null } },
      });

      const { data } = await page(ownDoor(connectionId));

      expect(
        data.map((call) => [call.outcome, call.mcp_method, call.tool_name, call.tool_error]),
      ).toEqual([
        ["upstream_timeout", "tools/call", "search", null],
        ["200", "tools/call", "search", true],
        ["200", "tools/list", null, null],
      ]);
    });

    it("lists the calls made from every space, and none of another connection", async () => {
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      const connectionId = await seedIntegrationConnection(ctx, CRM);
      const otherConnectionId = await seedIntegrationConnection(ctx, CRM);
      await record(connectionId);
      await record(connectionId, { spaceId: elsewhere.id });
      await record(otherConnectionId);

      const body = await page(ownDoor(connectionId));

      expect(body.data.map((call) => call.spaceId)).toEqual([elsewhere.id, ctx.defaultSpaceId]);
      expect(new Set(body.data.map((call) => call.connection_id))).toEqual(new Set([connectionId]));
    });

    it("404s a connection the caller does not own, though they made calls with it", async () => {
      const connectionId = await seedIntegrationConnection(ctx, CRM);
      await record(connectionId, { actor: { type: "user", id: colleague.user.id } });

      const res = await app.request(ownDoor(connectionId), { headers: authHeaders(colleague) });

      expect(res.status).toBe(404);
    });

    it("404s an unknown or malformed connection id", async () => {
      for (const id of [crypto.randomUUID(), "not-a-uuid"]) {
        const res = await app.request(ownDoor(id), { headers: authHeaders(ctx) });
        expect(res.status).toBe(404);
      }
    });

    it("caps a delegated credential with integrations:read and confines it to its space", async () => {
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      const connectionId = await seedIntegrationConnection(ctx, CRM);
      await record(connectionId);
      await record(connectionId, { spaceId: elsewhere.id });
      const key = (scopes: string[]) =>
        seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          scopes,
        });

      const reader = await key(["integrations:read"]);
      const body = await page(ownDoor(connectionId), {
        Authorization: `Bearer ${reader.rawKey}`,
      });
      expect(body.data.map((call) => call.spaceId)).toEqual([ctx.defaultSpaceId]);

      const stranger = await key(["agents:read"]);
      const refused = await app.request(ownDoor(connectionId), {
        headers: { Authorization: `Bearer ${stranger.rawKey}` },
      });
      expect(refused.status).toBe(403);
    });

    it("under Appstrate-User, reads the end-user's own connections only", async () => {
      const endUser = await seedEndUser({ spaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      const theirs = await seedIntegrationConnection(ctx, CRM, { endUserId: endUser.id });
      const creators = await seedIntegrationConnection(ctx, CRM);
      await record(theirs, { actor: { type: "end_user", id: endUser.id }, requestId: "req_eu" });
      await record(creators, { requestId: "req_creator" });
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["integrations:read"],
      });
      const asKey = { Authorization: `Bearer ${key.rawKey}` };
      const asEndUser = { ...asKey, "Appstrate-User": endUser.id };

      const own = await page(ownDoor(theirs), asEndUser);
      expect(own.data.map((call) => [call.request_id, call.owner_type, call.owner_id])).toEqual([
        ["req_eu", "end_user", endUser.id],
      ]);
      // The key's creator owns the other connection; the end-user acting through the key does not.
      const refused = await app.request(ownDoor(creators), { headers: asEndUser });
      expect(refused.status).toBe(404);

      // And the reverse: the key alone acts as its creator.
      expect((await page(ownDoor(creators), asKey)).data.map((call) => call.request_id)).toEqual([
        "req_creator",
      ]);
      expect((await app.request(ownDoor(theirs), { headers: asKey })).status).toBe(404);
    });

    it("refuses the space door's filters, which would tell who called from another space", async () => {
      const connectionId = await seedIntegrationConnection(ctx, CRM);

      for (const query of [
        `connection_id=${connectionId}`,
        `integration_package_id=${CRM}`,
        "agent_package_id=@calls/agent",
        "origin=agent",
        "tool_name=search",
        "tool_call_id=toolu_1",
        "failed=true",
      ]) {
        const res = await app.request(`${ownDoor(connectionId)}?${query}`, {
          headers: authHeaders(ctx),
        });
        expect([query, res.status]).toEqual([query, 400]);
      }
    });
  });

  // ─── Space door ─────────────────────────────────────────

  describe("GET /api/integrations/calls", () => {
    it("requires integrations:configure: a member or a key without it is refused, its holder reads", async () => {
      const member = await app.request(SPACE_DOOR, { headers: authHeaders(colleague) });
      expect(member.status).toBe(403);

      // The owner's own key: its creator holds `configure`, its scopes do not.
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["integrations:read"],
      });
      const viaKey = await app.request(SPACE_DOOR, {
        headers: { Authorization: `Bearer ${key.rawKey}` },
      });
      expect(viaKey.status).toBe(403);

      expect((await page(SPACE_DOOR)).data).toEqual([]);
    });

    it("lists the space's calls whatever the connection and its owner", async () => {
      const mine = await seedIntegrationConnection(ctx, CRM);
      const theirs = await seedIntegrationConnection(colleague, CRM);
      await record(mine);
      await record(theirs, { actor: { type: "user", id: colleague.user.id } });

      const body = await page(SPACE_DOOR);

      expect(body.data.map((call) => [call.connection_id, call.owner_id])).toEqual([
        [theirs, colleague.user.id],
        [mine, ctx.user.id],
      ]);
    });

    it("returns the chat conversation that issued a call, on both doors", async () => {
      const connectionId = await seedIntegrationConnection(ctx, CRM);
      await record(connectionId, { chatSessionId: "chat_1", requestId: "req_chat" });
      await record(connectionId, { runId: "run_1", requestId: "req_run" });

      for (const path of [SPACE_DOOR, ownDoor(connectionId)]) {
        const body = await page(path);
        expect(
          body.data.map((call) => [call.request_id, call.runId, call.chat_session_id]),
        ).toEqual([
          ["req_run", "run_1", null],
          ["req_chat", null, "chat_1"],
        ]);
      }
    });

    it("lists a call that used no connection, with no owner; the owner door never does", async () => {
      const connectionId = await seedIntegrationConnection(ctx, CRM);
      await record(connectionId, { requestId: "req_connection" });
      await record(null, { requestId: "req_unauthenticated" });

      const body = await page(SPACE_DOOR);

      expect(
        body.data.map((call) => [call.request_id, call.connection_id, call.owner_type]),
      ).toEqual([
        ["req_unauthenticated", null, null],
        ["req_connection", connectionId, "user"],
      ]);
      expect(body.data[0]!.owner_id).toBeNull();
      expect((await page(ownDoor(connectionId))).data.map((call) => call.request_id)).toEqual([
        "req_connection",
      ]);
    });

    it("never lists another space's calls, nor another organization's", async () => {
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      const outside = await createTestContext({ orgSlug: "outside" });
      const connectionId = await seedIntegrationConnection(ctx, CRM);
      await record(connectionId, { requestId: "req_here" });
      await record(connectionId, { spaceId: elsewhere.id, requestId: "req_elsewhere" });
      await record(crypto.randomUUID(), {
        orgId: outside.orgId,
        spaceId: outside.defaultSpaceId,
        requestId: "req_outside",
      });

      const requestIds = async (headers: Record<string, string>) =>
        (await page(SPACE_DOOR, headers)).data.map((call) => call.request_id);

      expect(await requestIds(authHeaders(ctx))).toEqual(["req_here"]);
      expect(await requestIds(authHeaders(ctx, { "X-Space-Id": elsewhere.id }))).toEqual([
        "req_elsewhere",
      ]);
      expect(await requestIds(authHeaders(outside))).toEqual(["req_outside"]);
    });

    it("filters by connection, actor, run and date", async () => {
      const crm = await seedIntegrationConnection(ctx, CRM);
      const mail = await seedIntegrationConnection(colleague, MAIL);
      await record(crm, { requestId: "req_old" });
      await record(crm, { requestId: "req_run", runId: "run_7" });
      await record(mail, {
        requestId: "req_mail",
        integrationId: MAIL,
        actor: { type: "user", id: colleague.user.id },
      });
      await record(mail, {
        requestId: "req_end_user",
        integrationId: MAIL,
        actor: { type: "end_user", id: "eu_1" },
      });
      await db
        .update(connectionCalls)
        .set({ createdAt: new Date("2026-01-01T00:00:00Z") })
        .where(eq(connectionCalls.requestId, "req_old"));

      const matching = async (query: string) =>
        (await page(`${SPACE_DOOR}?${query}`)).data.map((call) => call.request_id);

      expect(await matching(`connection_id=${crm}`)).toEqual(["req_run", "req_old"]);
      expect(await matching(`actor_id=${colleague.user.id}`)).toEqual(["req_mail"]);
      expect(await matching("actor_id=eu_1")).toEqual(["req_end_user"]);
      expect(await matching("runId=run_7")).toEqual(["req_run"]);
      expect(await matching("end_date=2026-06-01T00:00:00Z")).toEqual(["req_old"]);
      expect(await matching("start_date=2026-06-01T00:00:00Z")).toEqual([
        "req_end_user",
        "req_mail",
        "req_run",
      ]);
      expect(await matching(`connection_id=${mail}&actor_id=${colleague.user.id}`)).toEqual([
        "req_mail",
      ]);
    });

    it("filters by the action of a run, on the space's door and the organization's", async () => {
      const made = async (requestId: string, runId: string, toolCallId?: string) =>
        record(null, { requestId, runId, toolCallId });
      await made("req_chunk_1", "run_7", "toolu_a");
      await made("req_chunk_2", "run_7", "toolu_a");
      await made("req_sibling", "run_7", "toolu_b");
      await made("req_unknown", "run_7");
      await made("req_other_run", "run_8", "toolu_a");

      for (const door of [SPACE_DOOR, `/api/orgs/${ctx.orgId}/integrations/calls`]) {
        const matching = async (query: string) =>
          (await page(`${door}?${query}`)).data.map((call) => [call.request_id, call.tool_call_id]);
        expect(await matching("tool_call_id=toolu_a")).toEqual([
          ["req_other_run", "toolu_a"],
          ["req_chunk_2", "toolu_a"],
          ["req_chunk_1", "toolu_a"],
        ]);
        expect(await matching("tool_call_id=toolu_a&runId=run_7")).toEqual([
          ["req_chunk_2", "toolu_a"],
          ["req_chunk_1", "toolu_a"],
        ]);
        expect(await matching("tool_call_id=toolu_none")).toEqual([]);
      }
    });

    it("lists every exchange unfiltered, and an integration's calls only under its filter", async () => {
      await record(null, { requestId: "req_http" });
      await record(null, { requestId: "req_open", mcp: { method: "initialize" } });
      await record(null, { requestId: "req_list", mcp: { method: "tools/list" }, outcome: "500" });
      await record(null, {
        requestId: "req_tool",
        mcp: { method: "tools/call", tool: { name: "search", error: true } },
      });
      await record(null, { requestId: "req_mail", integrationId: MAIL });

      const matching = async (query: string) =>
        (await page(`${SPACE_DOOR}?${query}`)).data.map((call) => call.request_id);

      expect(await matching("")).toEqual([
        "req_mail",
        "req_tool",
        "req_list",
        "req_open",
        "req_http",
      ]);
      expect(await matching(`integration_package_id=${CRM}`)).toEqual(["req_tool", "req_http"]);
      expect(await matching("tool_name=search")).toEqual(["req_tool"]);
      expect(await matching("failed=true")).toEqual(["req_tool", "req_list"]);
      expect(await matching(`integration_package_id=${CRM}&failed=true`)).toEqual(["req_tool"]);
    });

    it("names the agent, the actor and the connection of each call, and filters by agent and origin", async () => {
      const agentId = "@calls/agent";
      const shadowId = "@inline/r-1";
      for (const id of [agentId, "@calls/gone", shadowId])
        await seedPackage({ id, orgId: ctx.orgId });
      const runOf = async (packageId: string, agentName: string) =>
        (await seedRun({ packageId, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, agentName })).id;
      const connectionId = await seedIntegrationConnection(ctx, CRM, { label: "Main account" });
      const endUser = await seedEndUser({
        spaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        name: "Ada",
      });
      await record(connectionId, { requestId: "req_run", runId: await runOf(agentId, "Triage") });
      await record(null, { requestId: "req_gone", runId: await runOf("@calls/gone", "Gone") });
      await record(null, { requestId: "req_inline", runId: await runOf(shadowId, "Shadow") });
      await db.delete(packages).where(eq(packages.id, "@calls/gone"));
      await record(null, {
        requestId: "req_chat",
        chatSessionId: "chat_1",
        actor: { type: "user", id: colleague.user.id },
      });
      await record(null, { requestId: "req_api", actor: { type: "end_user", id: endUser.id } });

      const { data } = await page(SPACE_DOOR);

      expect(
        data.map((call) => [
          call.request_id,
          call.origin,
          call.agent_package_id,
          call.agent_name,
          call.actor_name,
          call.connection_label,
        ]),
      ).toEqual([
        ["req_api", "api", null, null, "Ada", null],
        ["req_chat", "chat", null, null, colleague.user.name, null],
        ["req_inline", "inline_run", shadowId, null, ctx.user.name, null],
        ["req_gone", "deleted_agent", null, "Gone", ctx.user.name, null],
        ["req_run", "agent", agentId, "Triage", ctx.user.name, "Main account"],
      ]);

      const matching = async (query: string) =>
        (await page(`${SPACE_DOOR}?${query}`)).data.map((call) => call.request_id);
      expect(await matching(`agent_package_id=${agentId}`)).toEqual(["req_run"]);
      expect(await matching("origin=deleted_agent")).toEqual(["req_gone"]);
      expect(await matching("origin=chat")).toEqual(["req_chat"]);
      expect(await matching("origin=api")).toEqual(["req_api"]);
    });

    it("tells a reader who does not read the space's runs neither the agent nor the actor", async () => {
      await seedPackage({ id: "@calls/agent", orgId: ctx.orgId });
      const run = await seedRun({
        packageId: "@calls/agent",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        agentName: "Triage",
      });
      await record(null, { runId: run.id });
      const reader = authHeaders(await memberHolding(ctx, ["integrations:configure"]));

      expect((await page(SPACE_DOOR, reader)).data).toMatchObject([
        { origin: "agent", agent_package_id: null, agent_name: null, actor_name: null },
      ]);
      const probe = await page(`${SPACE_DOOR}?agent_package_id=@calls/agent`, reader);
      expect(probe.data).toEqual([]);
    });

    it("tells a live run of another space from a deleted agent, without naming its agent", async () => {
      await seedPackage({ id: "@calls/mine", orgId: ctx.orgId });
      const home = await seedSpace({ orgId: ctx.orgId, name: "Home" });
      const run = await seedRun({
        packageId: "@calls/mine",
        orgId: ctx.orgId,
        spaceId: home.id,
        agentName: "Mine",
      });
      await record(null, { runId: run.id });

      expect((await page(SPACE_DOOR)).data).toMatchObject([
        { origin: "agent", agent_package_id: null, agent_name: null, actor_name: ctx.user.name },
      ]);
      expect((await page(`${SPACE_DOOR}?agent_package_id=@calls/mine`)).data).toEqual([]);
    });

    it("shows the label of a member's connection only once it is shared into the call's space", async () => {
      const theirs = await seedIntegrationConnection(colleague, CRM, { label: "Perso" });
      const actor = { type: "user" as const, id: colleague.user.id };
      await record(theirs, { actor });
      const labels = async () =>
        (await page(SPACE_DOOR)).data.map((call) => [call.connection_id, call.connection_label]);

      expect(await labels()).toEqual([[theirs, null]]);
      await seedShares(theirs, [ctx.defaultSpaceId]);
      expect(await labels()).toEqual([[theirs, "Perso"]]);
    });

    it("400s an unknown filter or a malformed value instead of widening the list", async () => {
      for (const query of [
        "integration_package_id=crm",
        "agent_package_id=agent",
        "origin=robot",
        "failed=false",
        "tool_name=",
        "tool_call_id=",
        "end_date=9999-12-31T23:59:59-10:00",
        "actor=me",
        "connection_id=nope",
        "spaceId=nope",
        "start_date=yesterday",
        "startingAfter=abc",
        "limit=0",
        "limit=201",
      ]) {
        const res = await app.request(`${SPACE_DOOR}?${query}`, { headers: authHeaders(ctx) });
        expect([query, res.status]).toEqual([query, 400]);
      }
    });

    it("pages newest first on the row id, following the Link header", async () => {
      const connectionId = await seedIntegrationConnection(ctx, CRM);
      for (let i = 0; i < 5; i++) await record(connectionId, { requestId: `req_${i}` });

      const pages = await walkLinkPages<Page>(app, `${SPACE_DOOR}?limit=2`, authHeaders(ctx));

      expect(pages.map((p) => [p.data.length, p.hasMore])).toEqual([
        [2, true],
        [2, true],
        [1, false],
      ]);
      expect(pages.flatMap((p) => p.data.map((call) => call.request_id))).toEqual([
        "req_4",
        "req_3",
        "req_2",
        "req_1",
        "req_0",
      ]);
    });
  });

  // ─── Last use on the connection lists ──────────────────

  describe("lastUsedAt on the connection lists", () => {
    interface ListedConnection {
      id?: string;
      connection_id?: string;
      reconnected_at: string | null;
      lastUsedAt?: string | null;
    }

    async function meConnections(
      headers: Record<string, string> = authHeaders(ctx),
    ): Promise<Map<string, ListedConnection>> {
      const body = (await page("/api/me/connections", headers)) as unknown as {
        data: { connections: ListedConnection[] }[];
      };
      return new Map(
        body.data.flatMap((group) => group.connections.map((row) => [row.connection_id!, row])),
      );
    }

    async function spaceConnections(viewer: TestContext): Promise<Map<string, ListedConnection>> {
      const body = (await page(
        `/api/integrations/${CRM}/connections`,
        authHeaders(viewer),
      )) as unknown as { data: ListedConnection[] };
      return new Map(body.data.map((row) => [row.id!, row]));
    }

    it("GET /api/me/connections: the newest call's start, else its recording time, else null; never another connection's", async () => {
      const quiet = await seedIntegrationConnection(ctx, CRM);
      const used = await seedIntegrationConnection(ctx, CRM);
      const unstamped = await seedIntegrationConnection(ctx, MAIL);
      // The newest row wins, not the latest start: a run reports its calls in batches.
      await record(used, { calledAt: new Date("2026-01-01T00:00:00.000Z") });
      await record(used, { calledAt: new Date("2026-03-01T00:00:00.000Z") });
      await record(used, { calledAt: new Date("2026-02-01T00:00:00.000Z") });
      // A call whose start was not recorded falls back on when its row was written.
      await record(unstamped, { integrationId: MAIL });
      await db
        .update(connectionCalls)
        .set({ calledAt: null })
        .where(eq(connectionCalls.connectionId, unstamped));
      const [unstampedRow] = await db
        .select({ createdAt: connectionCalls.createdAt })
        .from(connectionCalls)
        .where(eq(connectionCalls.connectionId, unstamped));
      // Another member's call journaled with a connection of theirs.
      await record(await seedIntegrationConnection(colleague, CRM));

      const listed = await meConnections();

      expect(listed.size).toBe(3);
      expect(listed.get(quiet)).toMatchObject({ lastUsedAt: null, reconnected_at: null });
      expect(listed.get(used)?.lastUsedAt).toBe("2026-02-01T00:00:00.000Z");
      expect(listed.get(unstamped)?.lastUsedAt).toBe(unstampedRow!.createdAt.toISOString());
    });

    it("GET /api/me/connections: a credential bound to a space reads the last call made there, not a newer one elsewhere", async () => {
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      const connectionId = await seedIntegrationConnection(ctx, CRM);
      await record(connectionId, { calledAt: new Date("2026-01-01T00:00:00.000Z") });
      await record(connectionId, {
        spaceId: elsewhere.id,
        calledAt: new Date("2026-02-01T00:00:00.000Z"),
      });
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["integrations:read"],
      });

      const bound = await meConnections({ Authorization: `Bearer ${key.rawKey}` });
      expect(bound.get(connectionId)?.lastUsedAt).toBe("2026-01-01T00:00:00.000Z");
      // The session is confined to nothing: the newest call, wherever it was made.
      expect((await meConnections()).get(connectionId)?.lastUsedAt).toBe(
        "2026-02-01T00:00:00.000Z",
      );
    });

    it("GET /api/integrations/{packageId}/connections: the owner and the space's governor read it, no one else", async () => {
      const mine = await seedIntegrationConnection(ctx, CRM);
      const theirs = await seedIntegrationConnection(colleague, CRM);
      const theirsUnused = await seedIntegrationConnection(colleague, CRM);
      await seedShares(mine, [ctx.defaultSpaceId]);
      await seedShares(theirs, [ctx.defaultSpaceId]);
      await seedShares(theirsUnused, [ctx.defaultSpaceId]);
      await record(mine, { calledAt: new Date("2026-04-01T00:00:00.000Z") });
      await record(theirs, { calledAt: new Date("2026-05-01T00:00:00.000Z") });

      // The org owner holds `integrations:configure` here: every row's last use.
      const governed = await spaceConnections(ctx);
      expect(governed.get(mine)?.lastUsedAt).toBe("2026-04-01T00:00:00.000Z");
      expect(governed.get(theirs)?.lastUsedAt).toBe("2026-05-01T00:00:00.000Z");
      expect(governed.get(theirsUnused)).toMatchObject({ lastUsedAt: null });

      // A member without it reads their own rows' last use, and nothing of another's shared row.
      const member = await spaceConnections(colleague);
      expect(member.get(theirs)?.lastUsedAt).toBe("2026-05-01T00:00:00.000Z");
      expect(member.get(theirsUnused)).toMatchObject({ lastUsedAt: null });
      expect(member.get(mine)).toBeDefined();
      expect(member.get(mine)).not.toHaveProperty("lastUsedAt");
      expect(member.get(mine)?.reconnected_at).toBeNull();
    });

    it("GET /api/integrations/{packageId}/connections: the governor reads another's row through the space's calls only", async () => {
      const elsewhere = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
      const theirs = await seedIntegrationConnection(colleague, CRM);
      await seedShares(theirs, [ctx.defaultSpaceId]);
      const elsewhereCall = {
        spaceId: elsewhere.id,
        actor: { type: "user" as const, id: colleague.user.id },
        calledAt: new Date("2026-06-01T00:00:00.000Z"),
      };
      await record(theirs, elsewhereCall);

      // The space's journal shows the governor no call: neither does the list.
      expect((await page(SPACE_DOOR)).data).toEqual([]);
      expect((await spaceConnections(ctx)).get(theirs)).toMatchObject({ lastUsedAt: null });

      // A call made in the space is the one it reads, though a newer one was made elsewhere.
      await record(theirs, { calledAt: new Date("2026-05-01T00:00:00.000Z") });
      await record(theirs, { ...elsewhereCall, calledAt: new Date("2026-07-01T00:00:00.000Z") });
      expect((await spaceConnections(ctx)).get(theirs)?.lastUsedAt).toBe(
        "2026-05-01T00:00:00.000Z",
      );
      // Its owner reads every call made with it.
      expect((await spaceConnections(colleague)).get(theirs)?.lastUsedAt).toBe(
        "2026-07-01T00:00:00.000Z",
      );
    });

    it("GET /api/integrations/{packageId}: each auth's connections carry it under the same rule", async () => {
      // The detail lists the connections of the auths its manifest declares, where it is placed.
      await db
        .update(packages)
        .set({
          homeSpaceId: ctx.defaultSpaceId,
          draftManifest: localIntegrationManifest({
            name: CRM,
            version: "1.0.0",
            auths: {
              primary: {
                type: "api_key",
                authorizedUris: ["https://api.example.com/**"],
                credentialFields: ["api_key"],
                delivery: httpHeaderDelivery({ name: "X-Api-Key", field: "api_key" }),
              },
            },
          }),
        })
        .where(eq(packages.id, CRM));
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, CRM);
      const mine = await seedIntegrationConnection(ctx, CRM);
      const theirs = await seedIntegrationConnection(colleague, CRM);
      await seedShares(mine, [ctx.defaultSpaceId]);
      await seedShares(theirs, [ctx.defaultSpaceId]);
      await record(mine, { calledAt: new Date("2026-04-01T00:00:00.000Z") });
      await record(theirs, { calledAt: new Date("2026-05-01T00:00:00.000Z") });

      const detail = async (viewer: TestContext) => {
        const res = await app.request(`/api/integrations/${CRM}`, { headers: authHeaders(viewer) });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          auths: { auth_key: string; connections: ListedConnection[] }[];
        };
        const primary = body.auths.find((auth) => auth.auth_key === "primary")!;
        return new Map(primary.connections.map((row) => [row.id!, row]));
      };

      const owner = await detail(ctx);
      expect(owner.get(mine)?.lastUsedAt).toBe("2026-04-01T00:00:00.000Z");
      expect(owner.get(theirs)?.lastUsedAt).toBe("2026-05-01T00:00:00.000Z");

      const member = await detail(colleague);
      expect(member.get(theirs)?.lastUsedAt).toBe("2026-05-01T00:00:00.000Z");
      expect(member.get(mine)).toBeDefined();
      expect(member.get(mine)).not.toHaveProperty("lastUsedAt");
    });
  });

  // ─── Writer ─────────────────────────────────────────────

  describe("recordConnectionCalls", () => {
    const rows = () => db.select().from(connectionCalls);

    it("writes a batch over several connections in order, each row with its own owner", async () => {
      const mine = await seedIntegrationConnection(ctx, CRM);
      const endUser = await seedEndUser({ spaceId: ctx.defaultSpaceId, orgId: ctx.orgId });
      const theirs = await seedIntegrationConnection(ctx, MAIL, { endUserId: endUser.id });
      const other = await createTestContext({ orgSlug: "calls-other" });
      const foreign = await seedIntegrationConnection(other, CRM);

      await recordConnectionCalls([
        call(mine, { outcome: "200" }),
        call(theirs, { integrationId: MAIL, outcome: "201" }),
        call(mine, { outcome: "404" }),
        call(null, { outcome: "202" }),
        call(theirs, { integrationId: MAIL, outcome: "500" }),
        // Named in this organization, owned in another: no owner here.
        call(foreign, { outcome: "203" }),
      ]);

      const written = (await rows()).sort((a, b) => Number(a.id) - Number(b.id));
      expect(
        written.map((row) => ({
          connectionId: row.connectionId,
          outcome: row.outcome,
          ownerType: row.ownerType,
          ownerId: row.ownerId,
        })),
      ).toEqual([
        { connectionId: mine, outcome: "200", ownerType: "user", ownerId: ctx.user.id },
        { connectionId: theirs, outcome: "201", ownerType: "end_user", ownerId: endUser.id },
        { connectionId: mine, outcome: "404", ownerType: "user", ownerId: ctx.user.id },
        { connectionId: null, outcome: "202", ownerType: null, ownerId: null },
        { connectionId: theirs, outcome: "500", ownerType: "end_user", ownerId: endUser.id },
        { connectionId: foreign, outcome: "203", ownerType: null, ownerId: null },
      ]);
    });

    it("stores a call retried under the same (run, call id) once, and mints an id for a call with none", async () => {
      const callId = crypto.randomUUID();
      await recordConnectionCalls([call(null, { runId: "run_1", callId, requestId: null })]);
      await recordConnectionCalls([call(null, { runId: "run_1", callId, requestId: null })]);
      await recordConnectionCalls([call(null)]);

      const written = await rows();
      expect(written).toHaveLength(2);
      expect(written.find((row) => row.callId === callId)).toMatchObject({ requestId: null });
      expect(written.filter((row) => row.callId !== callId)[0]!.callId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("records a call whose connection is gone, with no owner", async () => {
      await record(crypto.randomUUID());

      const [row] = await rows();
      expect(row).toMatchObject({ ownerType: null, ownerId: null, outcome: "200" });
    });

    it("records a call that used no connection, with no connection and no owner", async () => {
      await record(null);

      const [row] = await rows();
      expect(row).toMatchObject({
        connectionId: null,
        ownerType: null,
        ownerId: null,
        integrationId: CRM,
        outcome: "200",
      });
    });

    it("caps the method and the host it stores", async () => {
      await record(null, { method: "X".repeat(40), host: "h".repeat(300) });

      const [row] = await rows();
      expect([row!.method.length, row!.host?.length]).toEqual([16, 255]);
    });

    it("stores a tool call id as the transcript does, a character Postgres refuses replaced", async () => {
      await record(null, { runId: "run_1", toolCallId: "toolu\u00001" });

      expect((await rows()).map((row) => row.toolCallId)).toEqual(["toolu\uFFFD1"]);
    });

    it("never throws: a call the database refuses is dropped", async () => {
      // `integration_connections.id` is a uuid column: the owner lookup throws, before any insert.
      await expect(record("not-a-uuid")).resolves.toBeUndefined();

      expect(await rows()).toHaveLength(0);
    });
  });
});
