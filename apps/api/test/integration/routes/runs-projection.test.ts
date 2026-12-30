// SPDX-License-Identifier: Apache-2.0

/**
 * What the enriched-run reads project out of the `runs` table.
 *
 * The three enriched read paths (`listRunsWithFilter`, `listGlobalRuns`,
 * `getRunFull`) select a NAMED column list, not the whole table: the row is
 * wider than the wire DTO, and eight of its columns — `modelCost`,
 * `resolvedIntegrationVersions`, `chatSessionId`, `sinkSecretEncrypted`,
 * `sinkExpiresAt`, `sinkClosedAt`, `lastEventSequence`, `lastHeartbeatAt` — are
 * never read by the mapper. `sinkSecretEncrypted` is an AES-256-GCM credential
 * ciphertext, so not fetching it is defence in depth on top of not emitting it.
 *
 * Narrowing a projection is exactly the change that silently drops a field from
 * an API response, so this pins both directions:
 *  - every DTO field a populated run carries still round-trips, on the LIST and
 *    on the DETAIL read (they use different query builders);
 *  - none of the excluded columns appears in the response under any casing.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { seedAgent, seedApiKey, seedRun, seedSchedule } from "../../helpers/seed.ts";
import { runColumnsFor } from "../../../src/services/state/runs.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";

const app = getTestApp();

/** Columns the projection deliberately does not fetch, in every casing they could surface as. */
const EXCLUDED_KEYS = [
  "modelCost",
  "model_cost",
  "resolvedIntegrationVersions",
  "resolved_integration_versions",
  "sinkSecretEncrypted",
  "sink_secret_encrypted",
  "sinkExpiresAt",
  "sink_expires_at",
  "sinkClosedAt",
  "sink_closed_at",
  "lastEventSequence",
  "last_event_sequence",
  "lastHeartbeatAt",
  "last_heartbeat_at",
  // `resolved_connections` IS read — but only through the display-safe
  // `connections_used` projection, which drops the internal connection id.
  "resolvedConnections",
  "resolved_connections",
];

const CLIENT_TOOLS = [{ name: "ask_question", parameters: { type: "object" }, strict: true }];

describe("Enriched run projection", () => {
  let ctx: TestContext;
  let runId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    const agent = await seedAgent({ id: `@${ctx.org.slug}/proj-agent`, orgId: ctx.orgId });
    const run = await seedRun({
      packageId: agent.id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "success",
      runNumber: 7,
      toolCallCount: 12,
      input: { q: "hello" },
      clientTools: CLIENT_TOOLS,
      result: { output: { ok: true } },
      checkpoint: { step: 2 },
      metadata: { source: "test" },
      contextSnapshot: { tokens: 10 },
      error: null,
      duration: 1234,
      cost: 0.25,
      costPricingStatus: "priced",
      tokenUsage: { input_tokens: 10, output_tokens: 5 },
      versionLabel: "1.0.0",
      versionRef: "1.0.0",
      modelLabel: "model-a",
      modelSource: "org",
      runnerName: "runner-a",
      runnerKind: "pi",
      agentScope: "@acme",
      agentName: "proj-agent",
      runOrigin: "platform",
      connectionOverrides: { "@acme/gmail": ["conn_1", "conn_2"] },
      dependencyOverrides: { "@acme/skill": "draft" },
      // Excluded-by-design columns, all populated so an accidental spread shows.
      modelCost: { input: 1, output: 2 },
      resolvedIntegrationVersions: {
        "@acme/gmail": { version: "9.9.9-internal-only", source: "version" },
      },
      sinkSecretEncrypted: "v1:super-secret-ciphertext",
      sinkExpiresAt: new Date(Date.now() + 3_600_000),
      lastEventSequence: 12,
      resolvedConnections: {
        "@acme/gmail": [
          // An organization pin bound it; the second entry is a snapshot written before `level`.
          {
            connectionId: "conn_1",
            label: "Work",
            accountId: "a@b.c",
            source: "admin_pin",
            level: "organization",
          },
          { connectionId: "conn_2", label: "Perso", accountId: "p@b.c", source: "admin_pin" },
        ],
      },
    });
    runId = run.id;
  });

  /** Fields whose presence AND value the DTO promises for the run seeded above. */
  function expectDtoRoundTrip(body: Record<string, unknown>) {
    expect(body.id).toBe(runId);
    expect(body.status).toBe("success");
    expect(body.runNumber).toBe(7);
    expect(body.input).toEqual({ q: "hello" });
    expect(body.client_tools).toEqual(CLIENT_TOOLS);
    expect(body.result).toEqual({ output: { ok: true } });
    expect(body.checkpoint).toEqual({ step: 2 });
    expect(body.metadata).toEqual({ source: "test" });
    expect(body.contextSnapshot).toEqual({ tokens: 10 });
    expect(body.duration).toBe(1234);
    expect(body.cost).toBe(0.25);
    expect(body.cost_pricing_status).toBe("priced");
    expect(body.token_usage).toEqual({ input_tokens: 10, output_tokens: 5 });
    expect(body.version_label).toBe("1.0.0");
    expect(body.version_ref).toBe("1.0.0");
    expect(body.model_label).toBe("model-a");
    expect(body.model_source).toBe("org");
    expect(body.runner_name).toBe("runner-a");
    expect(body.runner_kind).toBe("pi");
    expect(body.agent_scope).toBe("@acme");
    expect(body.agent_name).toBe("proj-agent");
    expect(body.runOrigin).toBe("platform");
    expect(body.connection_overrides).toEqual({ "@acme/gmail": ["conn_1", "conn_2"] });
    expect(body.dependency_overrides).toEqual({ "@acme/skill": "draft" });
    // A run seeded outside any in-process launch has no origin.
    expect(body.origin_run_id).toBeNull();
    expect(body.origin_chat_session_id).toBeNull();
    expect(body.origin_tool_call_id).toBeNull();
    expect(body.tool_call_count).toBe(12);
    expect(body.origin_run).toBeNull();
    expect(body.previous_run).toBeNull();
    expect(body.sub_runs).toBeNull();
    expect(body.started_at).toBeString();
    expect(body.orgId).toBe(ctx.orgId);
    expect(body.spaceId).toBe(ctx.defaultSpaceId);
    expect(body.userId).toBe(ctx.user.id);
    // Enrichment computed alongside the projection.
    expect(body.file_counts).toEqual({ input: 0, output: 0 });
    expect(body.unread).toBeBoolean();
    // `resolvedConnections` reaches the client only in its display-safe form —
    // one entry per BOUND connection, so the two connections of this single
    // integration produce two entries sharing an `integration_package_id`, and the raw
    // `connectionId` appears in neither.
    expect(body.connections_used).toEqual([
      {
        integration_package_id: "@acme/gmail",
        label: "Work",
        account_id: "a@b.c",
        source: "admin_pin",
        level: "organization",
      },
      {
        integration_package_id: "@acme/gmail",
        label: "Perso",
        account_id: "p@b.c",
        source: "admin_pin",
        level: null,
      },
    ]);
  }

  function expectNoInternalColumns(body: Record<string, unknown>) {
    for (const key of EXCLUDED_KEYS) {
      expect(body).not.toHaveProperty(key);
    }
    // Belt and braces: the ciphertext must not appear anywhere in the payload,
    // whatever key it might have been nested under.
    expect(JSON.stringify(body)).not.toContain("super-secret-ciphertext");
    expect(JSON.stringify(body)).not.toContain("9.9.9-internal-only");
  }

  it("round-trips every DTO field on the detail read", async () => {
    const res = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expectDtoRoundTrip(body);
    expectNoInternalColumns(body);
  });

  it("round-trips every DTO field on the list read", async () => {
    const res = await app.request("/api/runs", { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown>[] };
    const row = body.data.find((r) => r.id === runId);
    expect(row).toBeDefined();
    expectDtoRoundTrip(row!);
    expectNoInternalColumns(row!);
  });

  describe("`final_message`", () => {
    const say = (content: string) =>
      appendTranscriptEntry(
        { orgId: ctx.orgId },
        { runId },
        { kind: "message", role: "assistant", parts: [{ type: "text", content }] },
      );
    /** What both detail reads serve, which must agree. */
    async function finalMessage(): Promise<unknown> {
      const served: unknown[] = [];
      for (const path of [`/api/runs/${runId}`, `/api/orgs/${ctx.orgId}/runs/${runId}`]) {
        const res = await app.request(path, { headers: authHeaders(ctx) });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body).toHaveProperty("final_message");
        served.push(body.final_message);
      }
      expect(served[1]).toBe(served[0]);
      return served[0];
    }

    it("is the last message of an ended run with no output, whatever its status", async () => {
      await db.update(runs).set({ result: null }).where(eq(runs.id, runId));
      expect(await finalMessage()).toBeNull();
      await say("Looking.");
      await say("Found 3 invoices.");
      expect(await finalMessage()).toBe("Found 3 invoices.");
      await db.update(runs).set({ status: "failed", error: "x" }).where(eq(runs.id, runId));
      expect(await finalMessage()).toBe("Found 3 invoices.");
    });

    it("is served whole, as the transcript holds it", async () => {
      await db.update(runs).set({ result: null }).where(eq(runs.id, runId));
      const message = "a".repeat(100_000);
      await say(message);
      expect((await finalMessage()) === message).toBe(true);
    });

    it("is null when the run gave an output, and while it is in flight", async () => {
      await say("Found 3 invoices.");
      expect(await finalMessage()).toBeNull();
      await db.update(runs).set({ status: "running", result: null }).where(eq(runs.id, runId));
      expect(await finalMessage()).toBeNull();
    });

    it("is served to a reader of the run without `agents:read`", async () => {
      await db.update(runs).set({ result: null }).where(eq(runs.id, runId));
      await say("Found 3 invoices.");
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes: ["runs:read-all"],
      });
      const res = await app.request(`/api/runs/${runId}`, {
        headers: { Authorization: `Bearer ${key.rawKey}` },
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.input).toBeNull();
      expect(body.final_message).toBe("Found 3 invoices.");
    });

    it("is on no list", async () => {
      await db.update(runs).set({ result: null }).where(eq(runs.id, runId));
      await say("Found 3 invoices.");
      for (const path of [
        "/api/runs",
        `/api/orgs/${ctx.orgId}/runs`,
        `/api/agents/@${ctx.org.slug}/proj-agent/runs`,
      ]) {
        const res = await app.request(path, { headers: authHeaders(ctx) });
        const { data } = (await res.json()) as { data: Record<string, unknown>[] };
        expect(data.map((row) => row.id)).toEqual([runId]);
        expect(data[0]).not.toHaveProperty("final_message");
      }
    });
  });

  describe("?fields= projection", () => {
    const listRows = async (path: string) => {
      const res = await app.request(path, { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      return ((await res.json()) as { data: Record<string, unknown>[] }).data;
    };

    it("returns only the selected keys plus id", async () => {
      const [row] = await listRows("/api/runs?fields=status,duration");
      expect(Object.keys(row!).sort()).toEqual(["duration", "id", "status"]);
      expect(row).toEqual({ id: runId, status: "success", duration: 1234 });
    });

    it("serves result, input and client_tools when they are selected", async () => {
      const [row] = await listRows("/api/runs?fields=result,input,client_tools");
      expect(row).toEqual({
        id: runId,
        result: { output: { ok: true } },
        input: { q: "hello" },
        client_tools: CLIENT_TOOLS,
      });
    });

    it("counts input files from a stored input that the projection itself omits", async () => {
      await db
        .update(runs)
        .set({ input: { doc: "appfile://file_aaaaaaaa", docs: ["appfile://file_bbbbbbbb"] } })
        .where(eq(runs.id, runId));
      const [row] = await listRows("/api/runs?fields=file_counts");
      expect(row).toEqual({ id: runId, file_counts: { input: 2, output: 0 } });
    });

    it("reads the unbounded columns from the database only when a selected field needs them", () => {
      const columnsRead = (fields: string[]) =>
        db
          .select(runColumnsFor(new Set(fields)))
          .from(runs)
          .toSQL().sql;
      const unbounded = /"(result|input|message|reported_history|client_tools)"/;
      expect(columnsRead(["status"])).not.toMatch(unbounded);
      expect(columnsRead(["message_withheld"])).not.toMatch(unbounded);
      expect(columnsRead(["message"])).toContain('"message"');
      expect(columnsRead(["reported_history"])).toContain('"reported_history"');
      expect(columnsRead(["client_tools"])).toContain('"client_tools"');
      expect(columnsRead(["file_counts"])).toContain('"input"');
      expect(columnsRead(["result"])).toContain('"result"');
    });

    it("rejects an unknown field with the 400 listIntegrations answers", async () => {
      const res = await app.request("/api/runs?fields=status,bogus", { headers: authHeaders(ctx) });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string; param?: string; detail?: string };
      expect(body.code).toBe("invalid_request");
      expect(body.param).toBe("fields");
      expect(body.detail).toContain("bogus");
      const scoped = await app.request(
        `/api/agents/@${ctx.org.slug}/proj-agent/runs?fields=bogus`,
        {
          headers: authHeaders(ctx),
        },
      );
      expect(scoped.status).toBe(400);
    });

    it("projects the org-wide, per-agent and per-schedule lists the same way", async () => {
      const [orgRow] = await listRows(`/api/orgs/${ctx.orgId}/runs?fields=status`);
      expect(orgRow).toEqual({ id: runId, status: "success" });
      const [agentRow] = await listRows(
        `/api/agents/@${ctx.org.slug}/proj-agent/runs?fields=status`,
      );
      expect(agentRow).toEqual({ id: runId, status: "success" });
      const schedule = await seedSchedule({
        packageId: `@${ctx.org.slug}/proj-agent`,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
      });
      await db.update(runs).set({ scheduleId: schedule.id }).where(eq(runs.id, runId));
      const [scheduleRow] = await listRows(`/api/schedules/${schedule.id}/runs?fields=status`);
      expect(scheduleRow).toEqual({ id: runId, status: "success" });
    });

    it("leaves the full row untouched without fields", async () => {
      const [row] = await listRows("/api/runs");
      expect(row!.result).toEqual({ output: { ok: true } });
      expect(row!.input).toEqual({ q: "hello" });
      expect(row!.status).toBe("success");
    });
  });
});
