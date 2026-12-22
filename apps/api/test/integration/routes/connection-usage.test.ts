// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /api/integrations/{packageId}/usage` and its organization twin
 * `GET /api/orgs/{orgId}/integrations/{scope}/{name}/usage`: what an integration's calls add up to
 * over a period, with the definitions and the filters of the calls list.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { packages } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  memberHolding,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedApiKey,
  seedPackage,
  seedRun,
  seedSpace,
  seedSpaceGrant,
  seedSpaceMember,
  seedSpacePackage,
  seedUnreachableSpace,
} from "../../helpers/seed.ts";
import { journalCall } from "../../helpers/journal-calls.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import type { ConnectionUsage } from "../../../src/services/connection-usage.ts";
import type { SpaceConnectionCallView } from "../../../src/services/connection-calls.ts";

const app = getTestApp();

const CRM = "@usage/crm";
const AGENT = "@usage/agent";
const DAY = 86_400_000;

describe("integration usage", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "usage" });
    await seedPackage({ id: CRM, orgId: ctx.orgId, type: "integration" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId });
  });

  const spaceDoor = `/api/integrations/${CRM}/usage`;
  const orgDoor = () => `/api/orgs/${ctx.orgId}/integrations/${CRM}/usage`;

  /** The last seven days in UTC, unless `query` says otherwise. */
  const period = (query: Record<string, string> = {}) =>
    new URLSearchParams({
      start_date: new Date(Date.now() - 7 * DAY).toISOString(),
      end_date: new Date(Date.now() + 60_000).toISOString(),
      time_zone: "UTC",
      ...query,
    }).toString();

  const get = (path: string, headers = authHeaders(ctx)) => app.request(path, { headers });

  async function usage(
    query: Record<string, string> = {},
    door = spaceDoor,
    headers = authHeaders(ctx),
  ): Promise<ConnectionUsage> {
    const res = await get(`${door}?${period(query)}`, headers);
    expect(res.status).toBe(200);
    return (await res.json()) as ConnectionUsage;
  }

  const runOf = async (spaceId: string, overrides: Partial<Parameters<typeof seedRun>[0]> = {}) =>
    (
      await seedRun({
        packageId: AGENT,
        orgId: ctx.orgId,
        spaceId,
        agentScope: "usage",
        agentName: "Agent",
        ...overrides,
      })
    ).id;

  // ─── Definitions ────────────────────────────────────────

  it("counts calls only, tells failures from the tool and the outcome, and takes the median", async () => {
    await journalCall(ctx, CRM, { durationMs: 10 });
    await journalCall(ctx, CRM, { durationMs: 20, toolError: true });
    await journalCall(ctx, CRM, { durationMs: 30, outcome: "500", toolError: null });
    await journalCall(ctx, CRM, { durationMs: 40, outcome: "upstream_timeout", toolError: null });
    await journalCall(ctx, CRM, { durationMs: 1000, tool: null, outcome: "302", method: "GET" });
    // Never counted: a listing, a session opening.
    await journalCall(ctx, CRM, { mcp: { method: "tools/list" }, outcome: "500" });
    await journalCall(ctx, CRM, { mcp: { method: "initialize" } });

    const body = await usage();

    expect(body.totals).toEqual({
      calls: 5,
      failed: 3,
      median_duration_ms: 30,
      active_agents: 0,
    });
    expect(body.tools).toEqual([
      {
        tool_name: "search",
        method: null,
        host: null,
        calls: 4,
        failed: 3,
        median_duration_ms: 20,
      },
      {
        tool_name: null,
        method: "GET",
        host: "api.example.com",
        calls: 1,
        failed: 0,
        median_duration_ms: 1000,
      },
    ]);
    expect(body.tools_omitted).toBe(0);
  });

  it("names each caller: agents one by one, inline runs, conversations and clients as one each", async () => {
    const space = ctx.defaultSpaceId;
    const shadows = ["@inline/r-1", "@inline/r-2"];
    for (const id of shadows) await seedPackage({ id, orgId: ctx.orgId, ephemeral: true });
    const inline = await Promise.all(
      shadows.map((packageId) => runOf(space, { packageId, agentScope: "inline" })),
    );
    // Its shadow is gone: the stamped scope still tells an inline run.
    await db.delete(packages).where(eq(packages.id, shadows[1]!));
    await seedPackage({ id: "@usage/gone", orgId: ctx.orgId });
    const orphan = await runOf(space, { packageId: "@usage/gone" });
    await db.delete(packages).where(eq(packages.id, "@usage/gone"));

    const renamed = await runOf(space, { agentName: "Old name" });
    await journalCall(ctx, CRM, { runId: renamed });
    await journalCall(ctx, CRM, { runId: await runOf(space), toolError: true });
    await journalCall(ctx, CRM, { runId: inline[0] });
    await journalCall(ctx, CRM, { runId: inline[1] });
    await journalCall(ctx, CRM, { runId: orphan });
    await journalCall(ctx, CRM, { runId: "run_deleted" });
    await journalCall(ctx, CRM, { chatSessionId: "chat_1" });
    await journalCall(ctx, CRM, { chatSessionId: "chat_2" });
    await journalCall(ctx, CRM);

    const body = await usage();

    expect(
      Object.fromEntries(
        body.callers.map((c) => [c.origin, [c.agent_package_id, c.name, c.calls, c.failed]]),
      ),
    ).toEqual({
      agent: [AGENT, "Agent", 2, 1],
      inline_run: [null, null, 2, 0],
      deleted_agent: [null, null, 2, 0],
      chat: [null, null, 2, 0],
      api: [null, null, 1, 0],
    });
    expect(body.callers.every((c) => c.spaceId === space)).toBe(true);
    expect(new Date(body.callers[0]!.last_call_at).toISOString()).toBe(
      body.callers[0]!.last_call_at,
    );
    expect(body.callers_omitted).toBe(0);
    expect(body.totals).toMatchObject({ calls: 9, active_agents: 1 });
  });

  it("caps the tools it names and says how many it left out, the totals still whole", async () => {
    for (let i = 0; i < 103; i++) await journalCall(ctx, CRM, { tool: `tool_${i}` });
    await journalCall(ctx, CRM, { tool: "tool_102" });

    const body = await usage();

    expect(body.tools).toHaveLength(100);
    expect(body.tools[0]).toMatchObject({ tool_name: "tool_102", calls: 2 });
    expect(body.tools_omitted).toBe(3);
    expect(body.totals.calls).toBe(104);
  });

  it("caps the callers it names and says how many it left out, the totals still whole", async () => {
    for (let i = 0; i < 102; i++) {
      const packageId = `@usage/agent-${i}`;
      await seedPackage({ id: packageId, orgId: ctx.orgId });
      await journalCall(ctx, CRM, { runId: await runOf(ctx.defaultSpaceId, { packageId }) });
    }
    await journalCall(ctx, CRM, { chatSessionId: "chat_1" });
    await journalCall(ctx, CRM, { chatSessionId: "chat_1" });

    const body = await usage();

    expect(body.callers).toHaveLength(100);
    expect(body.callers[0]).toMatchObject({ origin: "chat", calls: 2 });
    expect(body.callers_omitted).toBe(3);
    expect(body.totals).toMatchObject({ calls: 104, active_agents: 102 });
  });

  it("says when the platform records no call of the integration, whose zeros then mean nothing", async () => {
    const restore = await installRuntimeBoundSystemPackages();
    try {
      const recorded = async (id: string) =>
        (await usage({}, spaceDoor.replace(CRM, id))).calls_recorded;
      expect(await recorded("@appstrate/platform")).toBe(false);
      // Part of the run too, but its sidecar journals each tool call.
      expect(await recorded("@appstrate/sandbox")).toBe(true);
      expect(await recorded(CRM)).toBe(true);
    } finally {
      restore();
    }
  });

  // ─── The list agrees ────────────────────────────────────

  it("totals what the calls list holds, under every filter", async () => {
    const run = await runOf(ctx.defaultSpaceId);
    const connectionId = crypto.randomUUID();
    await journalCall(ctx, CRM, { runId: run, toolError: true });
    await journalCall(ctx, CRM, { runId: run, tool: "create" });
    await journalCall(ctx, CRM, { chatSessionId: "chat_1", tool: "create", toolError: true });
    await journalCall(ctx, CRM, { connectionId, tool: null, outcome: "404" });
    await journalCall(ctx, CRM, { actor: { type: "end_user", id: "eu_1" } });
    await journalCall(ctx, CRM, { mcp: { method: "tools/list" } });
    await journalCall(ctx, "@usage/other", { runId: run });

    const expected: [Record<string, string>, number][] = [
      [{}, 5],
      [{ tool_name: "create" }, 2],
      [{ agent_package_id: AGENT }, 2],
      [{ origin: "agent" }, 2],
      [{ origin: "chat" }, 1],
      [{ origin: "api" }, 2],
      [{ origin: "inline_run" }, 0],
      [{ failed: "true" }, 3],
      [{ failed: "true", tool_name: "create" }, 1],
      [{ runId: run }, 2],
      [{ actor_id: "eu_1" }, 1],
      [{ connection_id: connectionId }, 1],
    ];
    for (const [filters, count] of expected) {
      const { totals, callers, tools, days } = await usage(filters);
      const { time_zone: _, ...listed } = Object.fromEntries(new URLSearchParams(period(filters)));
      const query = new URLSearchParams({ ...listed, integration_package_id: CRM });
      const list = (await (await get(`/api/integrations/calls?${query}`)).json()) as {
        data: SpaceConnectionCallView[];
      };
      const sum = (rows: { calls: number }[]) => rows.reduce((n, row) => n + row.calls, 0);
      expect([filters, totals.calls, sum(callers), sum(tools), sum(days)]).toEqual([
        filters,
        count,
        count,
        count,
        count,
      ]);
      expect([filters, list.data.length]).toEqual([filters, count]);
      expect(list.data.filter((call) => call.failed)).toHaveLength(totals.failed);
    }
  });

  // ─── Days ───────────────────────────────────────────────

  it("lists every calendar day of the period, the empty ones included, in the time zone asked", async () => {
    // 23:30 UTC on 9 June is 10 June in Paris and still 9 June in New York.
    await journalCall(ctx, CRM, { at: "2026-06-09T23:30:00Z", toolError: true });
    await journalCall(ctx, CRM, { at: "2026-06-11T12:00:00Z" });

    const days = async (time_zone: string, start_date: string, end_date: string) =>
      (await usage({ time_zone, start_date, end_date })).days.map((d) => [
        d.date,
        d.calls,
        d.failed,
      ]);

    expect(
      await days("Europe/Paris", "2026-06-09T00:00:00+02:00", "2026-06-11T23:59:59+02:00"),
    ).toEqual([
      ["2026-06-09", 0, 0],
      ["2026-06-10", 1, 1],
      ["2026-06-11", 1, 0],
    ]);
    expect(
      await days("America/New_York", "2026-06-09T00:00:00-04:00", "2026-06-11T23:59:59-04:00"),
    ).toEqual([
      ["2026-06-09", 1, 1],
      ["2026-06-10", 0, 0],
      ["2026-06-11", 1, 0],
    ]);
  });

  it("counts a day of 23 or 25 hours once", async () => {
    await journalCall(ctx, CRM, { at: "2026-03-29T00:30:00Z" });
    await journalCall(ctx, CRM, { at: "2026-03-29T21:30:00Z" });
    await journalCall(ctx, CRM, { at: "2026-10-25T00:30:00Z" });
    await journalCall(ctx, CRM, { at: "2026-10-25T01:30:00Z" });

    const spring = await usage({
      time_zone: "Europe/Paris",
      start_date: "2026-03-28T00:00:00+01:00",
      end_date: "2026-03-30T23:59:59+02:00",
    });
    expect(spring.days.map((d) => [d.date, d.calls])).toEqual([
      ["2026-03-28", 0],
      ["2026-03-29", 2],
      ["2026-03-30", 0],
    ]);
    const autumn = await usage({
      time_zone: "Europe/Paris",
      start_date: "2026-10-24T00:00:00+02:00",
      end_date: "2026-10-26T23:59:59+01:00",
    });
    expect(autumn.days.map((d) => [d.date, d.calls])).toEqual([
      ["2026-10-24", 0],
      ["2026-10-25", 2],
      ["2026-10-26", 0],
    ]);
  });

  it("answers a period without a call with its empty days and no median", async () => {
    const body = await usage({
      start_date: "2026-06-09T00:00:00Z",
      end_date: "2026-06-10T00:00:00Z",
    });
    expect(body).toEqual({
      calls_recorded: true,
      retention_days: 90,
      calls_recorded_since: null,
      totals: { calls: 0, failed: 0, median_duration_ms: null, active_agents: 0 },
      previous: null,
      days: [
        { date: "2026-06-09", calls: 0, failed: 0 },
        { date: "2026-06-10", calls: 0, failed: 0 },
      ],
      callers: [],
      callers_omitted: 0,
      tools: [],
      tools_omitted: 0,
    });
  });

  // ─── Previous period ────────────────────────────────────

  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

  it("says since when calls are recorded in the spaces it counts, whatever the period and filters", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Elsewhere" });
    const [oldest, here] = [ago(40), ago(20)];
    await journalCall(ctx, "@usage/other", { at: oldest, spaceId: other.id });
    await journalCall(ctx, CRM, { at: here });
    const week = { start_date: ago(7), end_date: ago(0) };
    const since = async (door: string, filters = {}) =>
      (await usage({ ...week, ...filters }, door)).calls_recorded_since;

    expect(await since(spaceDoor, { failed: "true" })).toBe(here);
    expect(await since(orgDoor())).toBe(oldest);
    expect(await since(orgDoor(), { spaceId: ctx.defaultSpaceId })).toBe(here);
  });

  it("gives the totals of the preceding period of equal length, under the same filters", async () => {
    // The space's oldest row, of another integration: the history starts there.
    await journalCall(ctx, "@usage/other", { at: ago(30) });
    await journalCall(ctx, CRM, { at: ago(16) });
    await journalCall(ctx, CRM, { at: ago(12), toolError: true, durationMs: 40 });
    await journalCall(ctx, CRM, { at: ago(10), tool: "create" });
    await journalCall(ctx, CRM, { at: ago(3) });
    const week = { start_date: ago(7), end_date: ago(0) };

    expect((await usage(week)).previous).toEqual({
      calls: 2,
      failed: 1,
      median_duration_ms: 10,
      active_agents: 0,
    });
    expect((await usage({ ...week, tool_name: "create" })).previous).toMatchObject({ calls: 1 });
  });

  it("gives no previous period the history or the retention window does not wholly cover", async () => {
    const week = { start_date: ago(7), end_date: ago(0) };
    expect((await usage(week)).previous).toBeNull();

    // Recorded since 12 days: the period from 14 to 7 days ago started before.
    await journalCall(ctx, CRM, { at: ago(12) });
    expect((await usage(week)).previous).toBeNull();
  });

  it("gives no previous period that starts before the retention window, whatever is still there", async () => {
    // Expired (90 days), not swept yet.
    await journalCall(ctx, CRM, { at: ago(95) });
    await journalCall(ctx, CRM, { at: ago(60) });

    const previous = async (days: number) =>
      (await usage({ start_date: ago(days), end_date: ago(0) })).previous;
    expect(await previous(46)).toBeNull();
    expect(await previous(44)).toMatchObject({ calls: 1 });
  });

  it("gives no previous period that starts before the integration's exchanges said what they were", async () => {
    // The space's oldest row: its history covers both weeks.
    await journalCall(ctx, "@usage/other", { at: ago(30) });
    const previous = async () =>
      (await usage({ start_date: ago(7), end_date: ago(0) })).previous?.calls ?? null;

    // A row without a method: a plain HTTP call, or any exchange recorded before methods were.
    await journalCall(ctx, CRM, { at: ago(20), tool: null });
    await journalCall(ctx, CRM, { at: ago(12), tool: null });
    expect(await previous()).toBe(1);

    // Its first named exchange falls inside the preceding week: what came before is not told apart.
    await journalCall(ctx, CRM, { at: ago(10) });
    expect(await previous()).toBeNull();
    await journalCall(ctx, CRM, { at: ago(3) });
    expect(await previous()).toBeNull();
  });

  it("compares an integration called both ways once its exchanges were named all along", async () => {
    await journalCall(ctx, CRM, { at: ago(20), mcp: { method: "tools/list" } });
    await journalCall(ctx, CRM, { at: ago(12), tool: null });
    await journalCall(ctx, CRM, { at: ago(10) });
    // Another integration, named later, says nothing of this one.
    await journalCall(ctx, "@usage/other", { at: ago(9) });

    const week = { start_date: ago(7), end_date: ago(0) };
    expect((await usage(week)).previous).toMatchObject({ calls: 2 });
  });

  // ─── Query ──────────────────────────────────────────────

  it("400s a missing or malformed parameter, a bad time zone included", async () => {
    const malformed: Record<string, string>[] = [
      { time_zone: "Europe/Nowhere" },
      { time_zone: "+02:00" },
      { time_zone: "CET" },
      // Known to `Intl`, not to Postgres.
      { time_zone: "US/Pacific-New" },
      { time_zone: "UTC'; DROP TABLE runs; --" },
      { time_zone: "" },
      { start_date: "yesterday" },
      { start_date: "0000-01-01T00:00:00Z", end_date: "0000-01-02T00:00:00Z" },
      { start_date: "2026-06-02T00:00:00Z", end_date: "2026-06-01T00:00:00Z" },
      { start_date: "2025-01-01T00:00:00Z", end_date: "2026-06-01T00:00:00Z" },
      { origin: "robot" },
      { failed: "false" },
      { agent_package_id: "nope" },
      { tool_name: "a\0b" },
      { integration_package_id: CRM },
      { limit: "10" },
    ];
    for (const bad of malformed) {
      const res = await get(`${spaceDoor}?${period(bad)}`);
      expect([bad, res.status]).toEqual([bad, 400]);
    }
    for (const missing of ["start_date", "end_date", "time_zone"]) {
      const query = new URLSearchParams(period());
      query.delete(missing);
      expect([missing, (await get(`${spaceDoor}?${query}`)).status]).toEqual([missing, 400]);
    }
  });

  it("404s an integration the space does not hold, 409s another type of package", async () => {
    expect((await get(`/api/integrations/@usage/absent/usage?${period()}`)).status).toBe(404);
    expect((await get(`/api/integrations/${AGENT}/usage?${period()}`)).status).toBe(409);
    const absent = orgDoor().replace(CRM, "@usage/absent");
    expect((await get(`${absent}?${period()}`)).status).toBe(404);
    expect((await get(`${orgDoor().replace(CRM, AGENT)}?${period()}`)).status).toBe(404);
  });

  // ─── Who reads ──────────────────────────────────────────

  it("answers the holders of integrations:configure, by session only", async () => {
    await journalCall(ctx, CRM, { runId: await runOf(ctx.defaultSpaceId) });
    const status = async (headers: Record<string, string>, door = spaceDoor) =>
      (await get(`${door}?${period()}`, headers)).status;

    for (const [role, expected] of [
      ["admin", 200],
      ["builder", 200],
      ["operator", 403],
      ["runner", 403],
      ["viewer", 403],
    ] as const) {
      const member = await memberContext(ctx, "member", role);
      expect([role, await status(authHeaders(member))]).toEqual([role, expected]);
      // Across spaces, a caller who may read none finds no integration.
      expect([role, await status({ Cookie: member.cookie }, orgDoor())]).toEqual([
        role,
        expected === 200 ? 200 : 404,
      ]);
    }

    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["integrations:read"],
    });
    const asKey = { Authorization: `Bearer ${key.rawKey}` };
    expect(await status(asKey)).toBe(403);
    expect(await status(asKey, orgDoor())).toBe(403);

    const persona = authHeaders(ctx, { "X-View-As": "org_role=member" });
    expect(await status(persona)).toBe(403);
    expect(await status(persona, orgDoor())).toBe(404);

    const outsider = await createTestContext({ orgSlug: "outsider" });
    expect(await status({ Cookie: outsider.cookie }, orgDoor())).toBe(403);
    expect(await status(authHeaders(outsider))).toBe(404);
  });

  it("names no agent to a reader who does not read the space's runs, and counts its calls all the same", async () => {
    await seedPackage({ id: "@usage/second", orgId: ctx.orgId });
    await journalCall(ctx, CRM, { runId: await runOf(ctx.defaultSpaceId) });
    await journalCall(ctx, CRM, {
      runId: await runOf(ctx.defaultSpaceId, { packageId: "@usage/second" }),
    });
    const reader = authHeaders(await memberHolding(ctx, ["integrations:configure"]));

    const body = await usage({}, spaceDoor, reader);

    expect(body.totals).toMatchObject({ calls: 2, active_agents: 2 });
    expect(body.callers).toEqual([
      expect.objectContaining({ origin: "agent", agent_package_id: null, name: null, calls: 2 }),
    ]);
    const probe = await usage({ agent_package_id: AGENT }, spaceDoor, reader);
    expect(probe.totals.calls).toBe(0);
  });

  // ─── Across spaces ──────────────────────────────────────

  it("sums the spaces where the caller configures integrations, each row with its space", async () => {
    const configured = await seedSpace({ orgId: ctx.orgId, name: "Configured" });
    const operated = await seedSpace({ orgId: ctx.orgId, name: "Operated" });
    const unnamed = await seedSpace({ orgId: ctx.orgId, name: "Unnamed" });
    const personal = await seedUnreachableSpace(ctx.orgId);
    for (const id of [configured.id, operated.id, unnamed.id, personal]) {
      await seedSpacePackage(id, CRM);
    }
    const member = await memberContext(ctx, "member", "builder");
    const userId = member.user.id;
    await seedSpaceMember({ spaceId: configured.id, userId, presetRole: "admin" });
    await seedSpaceMember({ spaceId: operated.id, userId, presetRole: "operator" });
    await seedSpaceGrant({
      orgId: ctx.orgId,
      spaceId: unnamed.id,
      userId,
      permissions: ["integrations:configure"],
    });
    for (const spaceId of [ctx.defaultSpaceId, configured.id, operated.id, unnamed.id, personal]) {
      await journalCall(ctx, CRM, { spaceId, runId: await runOf(spaceId) });
    }
    // Same integration id, another organization.
    const outside = await createTestContext({ orgSlug: "outside" });
    await journalCall(outside, CRM);

    const mine = await usage({}, orgDoor(), { Cookie: member.cookie });
    expect(mine.totals).toMatchObject({ calls: 3, active_agents: 1 });
    expect(new Map(mine.callers.map((c) => [c.spaceId, c.agent_package_id]))).toEqual(
      new Map([
        [ctx.defaultSpaceId, AGENT],
        [configured.id, AGENT],
        [unnamed.id, null],
      ]),
    );

    // The organization's owner governs every team space, never another member's personal one.
    const owners = await usage({}, orgDoor());
    expect(new Set(owners.callers.map((c) => c.spaceId))).toEqual(
      new Set([ctx.defaultSpaceId, configured.id, operated.id, unnamed.id]),
    );

    // The space door counts its own space.
    expect((await usage()).totals.calls).toBe(1);

    // The list twin holds the same calls.
    const { time_zone: _, ...listed } = Object.fromEntries(new URLSearchParams(period()));
    const query = new URLSearchParams({ ...listed, integration_package_id: CRM });
    const res = await get(`/api/orgs/${ctx.orgId}/integrations/calls?${query}`, {
      Cookie: member.cookie,
    });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: SpaceConnectionCallView[] };
    expect(data.map((call) => [call.spaceId, call.agent_package_id, call.actor_name])).toEqual([
      [unnamed.id, null, null],
      [configured.id, AGENT, ctx.user.name],
      [ctx.defaultSpaceId, AGENT, ctx.user.name],
    ]);
  });

  it("narrows the calls and their usage to the picked spaces, never widening", async () => {
    const configured = await seedSpace({ orgId: ctx.orgId, name: "Configured" });
    const operated = await seedSpace({ orgId: ctx.orgId, name: "Operated" });
    for (const { id } of [configured, operated]) await seedSpacePackage(id, CRM);
    const member = await memberContext(ctx, "member", "builder");
    const userId = member.user.id;
    await seedSpaceMember({ spaceId: configured.id, userId, presetRole: "admin" });
    await seedSpaceMember({ spaceId: operated.id, userId, presetRole: "operator" });
    for (const spaceId of [ctx.defaultSpaceId, configured.id, operated.id]) {
      await journalCall(ctx, CRM, { spaceId });
    }
    const headers = { Cookie: member.cookie };
    const picked = async (...ids: string[]) => {
      const spaceId = ids.join(",");
      const { totals, callers } = await usage({ spaceId }, orgDoor(), headers);
      const query = new URLSearchParams({ spaceId, integration_package_id: CRM });
      const res = await get(`/api/orgs/${ctx.orgId}/integrations/calls?${query}`, headers);
      expect(res.status).toBe(200);
      const { data } = (await res.json()) as { data: SpaceConnectionCallView[] };
      const listed = data.map((call) => call.spaceId).sort();
      expect(callers.map((c) => c.spaceId).sort()).toEqual(listed);
      expect(totals.calls).toBe(listed.length);
      return listed;
    };

    expect(await picked(configured.id)).toEqual([configured.id]);
    expect(await picked(configured.id, ctx.defaultSpaceId)).toEqual(
      [configured.id, ctx.defaultSpaceId].sort(),
    );
    // Not configured by the caller: nothing, not a refusal, alone or beside a reached one.
    expect(await picked(operated.id)).toEqual([]);
    expect(await picked(configured.id, operated.id)).toEqual([configured.id]);
    // An empty value is no filter.
    expect(await picked("")).toEqual([configured.id, ctx.defaultSpaceId].sort());

    // In a space, another space's id matches nothing.
    expect((await usage({ spaceId: configured.id })).totals.calls).toBe(0);
    expect((await get(`${orgDoor()}?${period({ spaceId: "nope" })}`, headers)).status).toBe(400);
  });
});
