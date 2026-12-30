// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  createTestContext,
  authHeaders,
  addOrgMember,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedApiKey,
  seedRun,
  seedEndUser,
  seedSpace,
  seedSpacePackage,
} from "../../helpers/seed.ts";
import { recordRunFinished, markRunRead } from "../../../src/services/state/run-reads.ts";
import { createFailedRun } from "../../../src/services/state/runs.ts";
import { createAgentMessageNotifications } from "../../../src/services/state/notifications.ts";
import { deleteEndUser } from "../../../src/services/end-users.ts";
import { removeMember } from "../../../src/services/organizations.ts";
import { synthesiseFinalize } from "../../../src/services/run-event-ingestion.ts";
import { db } from "@appstrate/db/client";
import { backendPid, waitsOn } from "../../helpers/pg-locks.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import {
  chatSessions,
  notifications,
  organizationMembers,
  runReads,
  runs,
  type NotificationPayloads,
} from "@appstrate/db/schema";
import { and, asc, eq, sql } from "drizzle-orm";

const app = getTestApp();

// A run's read state is the per-recipient `run_reads` row. A run that failed or
// timed out also writes a `run_failed` notification (the bell), or counts in the
// unread one its agent already has; opening the latest run acknowledges it. The read state is read through the run surfaces
// (`GET /api/runs?unread=true`, the `unread` flag, `unread_count` on
// `GET /api/agents`) and written through `PUT /api/runs/{id}/read` and
// `PUT /api/runs/read-all`.

describe("Run read state (per-recipient)", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "notiforg" });
  });

  const scope = () => ({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });

  /** Headers for an arbitrary user acting within ctx's org/space. */
  function headersFor(user: { cookie: string }): Record<string, string> {
    return {
      Cookie: user.cookie,
      "X-Org-Id": ctx.orgId,
      "X-Space-Id": ctx.defaultSpaceId,
    };
  }

  /**
   * Seed an agent + a run, then run the real fan-out. Returns the run record.
   * `actor` controls the recipient model: own user, an end-user, or none
   * (schedule / actor-less → fan out to org admins/owners).
   */
  async function seedFinishedRun(opts: {
    agentName?: string;
    actor: { userId: string } | { endUserId: string } | "schedule";
    status?: "success" | "failed" | "timeout";
  }) {
    const agentName = opts.agentName ?? "notif-agent";
    const id = `@notiforg/${agentName}`;
    await seedAgent({ id, orgId: ctx.orgId, createdBy: ctx.user.id }).catch(() => {});
    // Placed and switched on, so the agent index (`GET /api/agents`) lists it.
    await seedSpacePackage(ctx.defaultSpaceId, id);
    const run = await seedRun({
      packageId: id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: opts.status ?? "success",
      ...(opts.actor === "schedule" ? {} : opts.actor),
    });
    await recordRunFinished(scope(), run.id);
    return run;
  }

  /** The caller's unread run count: the `total` of the unread-filtered run list. */
  async function unreadCount(headers: Record<string, string>): Promise<number> {
    const res = await app.request("/api/runs?unread=true&limit=1", { headers });
    expect(res.status).toBe(200);
    return ((await res.json()) as { total: number }).total;
  }

  /** Ids of the runs the caller has not read yet. */
  async function unreadRunIds(headers: Record<string, string>): Promise<string[]> {
    const res = await app.request("/api/runs?unread=true", { headers });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Array<{ id: string }> }).data.map((r) => r.id);
  }

  async function markRead(headers: Record<string, string>, runId: string): Promise<number> {
    const res = await app.request(`/api/runs/${runId}/read`, { method: "PUT", headers });
    return res.status;
  }

  async function readAll(headers: Record<string, string>): Promise<Response> {
    return app.request("/api/runs/read-all", { method: "PUT", headers });
  }

  /** The `run_reads` rows of one run, straight from the table. */
  async function rowsOf(runId: string) {
    return db
      .select({
        recipientType: runReads.recipientType,
        recipientId: runReads.recipientId,
        readAt: runReads.readAt,
      })
      .from(runReads)
      .where(eq(runReads.runId, runId));
  }

  /** The bell's notifications of one run, every kind. */
  async function notificationsOf(runId: string) {
    return db
      .select({
        id: notifications.id,
        recipientId: notifications.recipientId,
        type: notifications.type,
        payload: notifications.payload,
        readAt: notifications.readAt,
      })
      .from(notifications)
      .where(eq(notifications.runId, runId));
  }

  /** The caller's unread bell count. */
  async function bellCount(headers: Record<string, string>): Promise<number> {
    const res = await app.request("/api/notifications/unread-count", { headers });
    expect(res.status).toBe(200);
    return ((await res.json()) as { count: number }).count;
  }

  // ─── Fan-out ───────────────────────────────────────────────

  describe("fan-out on finalize", () => {
    it("creates exactly one read-state row for a dashboard-user run", async () => {
      await seedFinishedRun({ actor: { userId: ctx.user.id } });
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });

    it("an end-user run is unread for the end-user, not for org members", async () => {
      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        name: "External",
      });
      await seedFinishedRun({ agentName: "eu-agent", actor: { endUserId: eu.id } });

      // The triggering org member is NOT a recipient.
      expect(await unreadCount(authHeaders(ctx))).toBe(0);
    });

    it("actor-less run fans out to org admins/owners only, not plain members", async () => {
      const admin = await createTestUser();
      await addOrgMember(ctx.orgId, admin.id, "admin");
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, member.id, "member");

      await seedFinishedRun({ agentName: "sched-agent", actor: "schedule" });

      // ctx.user is the org owner → recipient; the admin → recipient.
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
      expect(await unreadCount(headersFor(admin))).toBe(1);
      // Plain member is NOT a recipient.
      expect(await unreadCount(headersFor(member))).toBe(0);
    });

    it("is idempotent — a second fan-out for the same run creates no duplicate", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id } });
      await recordRunFinished(scope(), run.id);

      expect(await rowsOf(run.id)).toHaveLength(1); // primary key → onConflictDoNothing
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });

    it("a successful run creates a read-state row and NO notification", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id }, status: "success" });

      expect(await rowsOf(run.id)).toHaveLength(1);
      expect(await notificationsOf(run.id)).toHaveLength(0);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([run.id]);
      expect(await bellCount(authHeaders(ctx))).toBe(0);
    });

    for (const status of ["failed", "timeout"] as const) {
      it(`a ${status} run creates a read-state row AND a notification carrying its status`, async () => {
        const run = await seedFinishedRun({ actor: { userId: ctx.user.id }, status });

        expect(await rowsOf(run.id)).toHaveLength(1);
        const notified = await notificationsOf(run.id);
        expect(notified).toHaveLength(1);
        expect((notified[0]!.payload as { status?: string }).status).toBe(status);
        expect(await unreadRunIds(authHeaders(ctx))).toEqual([run.id]);
        expect(await bellCount(authHeaders(ctx))).toBe(1);
      });
    }

    it("an actor-less failed run notifies each admin/owner once", async () => {
      const admin = await createTestUser();
      await addOrgMember(ctx.orgId, admin.id, "admin");
      const run = await seedFinishedRun({
        agentName: "fail-sched",
        actor: "schedule",
        status: "failed",
      });

      expect(await rowsOf(run.id)).toHaveLength(2);
      expect(await notificationsOf(run.id)).toHaveLength(2);
      expect(await bellCount(headersFor(admin))).toBe(1);
    });

    it("is exactly-once under a concurrent double fan-out (unique index, not just app logic)", async () => {
      // Seed the run without fanning out, then fire the fan-out twice
      // concurrently — the partial unique indexes must enforce a single row
      // even when onConflictDoNothing races with itself.
      await seedAgent({
        id: "@notiforg/race-agent",
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      }).catch(() => {});
      const run = await seedRun({
        packageId: "@notiforg/race-agent",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        status: "success",
        userId: ctx.user.id,
      });

      await Promise.all([recordRunFinished(scope(), run.id), recordRunFinished(scope(), run.id)]);
      // Exactly one of the two racers wins the insert; the other no-ops.
      expect(await rowsOf(run.id)).toHaveLength(1);
    });
  });

  // ─── The failure notice: its cause and its count ─────────────

  describe("the failure notice", () => {
    type Finish = Omit<Partial<Parameters<typeof seedRun>[0]>, "packageId"> & { agent?: string };

    /** A finished run of the caller, not recorded yet; `failed` unless told otherwise. */
    async function seedEnded({ agent = "flaky", ...run }: Finish = {}) {
      const packageId = `@notiforg/${agent}`;
      await seedAgent({ id: packageId, orgId: ctx.orgId, createdBy: ctx.user.id }).catch(() => {});
      return seedRun({
        packageId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        status: "failed",
        userId: ctx.user.id,
        ...run,
      });
    }

    async function fail(opts: Finish = {}) {
      const run = await seedEnded(opts);
      await recordRunFinished({ orgId: run.orgId, spaceId: run.spaceId }, run.id);
      return run;
    }

    /** Every `run_failed` row, oldest first. */
    async function failureNotices() {
      const rows = await db
        .select()
        .from(notifications)
        .where(eq(notifications.type, "run_failed"))
        .orderBy(asc(notifications.createdAt));
      return rows.map((r) => ({
        ...r,
        payload: r.payload as NotificationPayloads["run_failed"],
      }));
    }

    it("carries the run's error and model error, as the feed serves them", async () => {
      await fail({
        error: "The agent stopped: 429 rate limited",
        modelErrorCategory: "rate_limited",
        modelErrorStatus: 429,
        modelErrorMessage: "Slow down",
      });

      const res = await app.request("/api/notifications", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const { data } = (await res.json()) as { data: { payload: unknown; createdAt: string }[] };
      expect(data).toHaveLength(1);
      expect(data[0]!.payload).toEqual({
        packageId: "@notiforg/flaky",
        agent_name: null,
        status: "failed",
        error: "The agent stopped: 429 rate limited",
        model_error: {
          category: "rate_limited",
          retryable: true,
          status: 429,
          message: "Slow down",
        },
        failures: 1,
        first_failed_at: data[0]!.createdAt,
      });
    });

    it("cuts both texts to 300 characters, never through one", async () => {
      // 299 letters then emojis: a cut by UTF-16 unit would keep half of the first.
      const long = "a".repeat(299) + "😀".repeat(400);
      const cut = "a".repeat(299) + "😀";
      await fail({ error: long, modelErrorCategory: "unknown", modelErrorMessage: long });

      const [notice] = await failureNotices();
      expect(notice!.payload.error).toBe(cut);
      expect(notice!.payload.model_error?.message).toBe(cut);
    });

    it("says null for a cause the run does not have", async () => {
      await fail({ status: "timeout" });
      const [notice] = await failureNotices();
      expect(notice!.payload).toMatchObject({ status: "timeout", error: null, model_error: null });
    });

    it("counts an agent's failures in one unread notice, the latest run's", async () => {
      await fail({ error: "first" });
      const [first] = await failureNotices();
      // Dated apart from the failures to come.
      const start = "2026-01-01T00:00:00.000Z";
      await db.update(notifications).set({
        createdAt: new Date(start),
        payload: { ...first!.payload, first_failed_at: start },
      });
      await fail({ error: "second", status: "timeout" });
      const third = await fail({ error: "third" });

      const rows = await failureNotices();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: first!.id,
        runId: third.id,
        readAt: null,
        payload: { status: "failed", error: "third", failures: 3, first_failed_at: start },
      });
      expect(rows[0]!.createdAt.getTime()).toBeGreaterThan(new Date(start).getTime());
      expect(await bellCount(authHeaders(ctx))).toBe(1);
      // Each run keeps its own read state.
      expect(await unreadCount(authHeaders(ctx))).toBe(3);
    });

    it("counts two runs that finish together, for every recipient", async () => {
      const admin = await createTestUser();
      await addOrgMember(ctx.orgId, admin.id, "admin");
      const runsEnded = await Promise.all([
        seedEnded({ userId: null }),
        seedEnded({ userId: null }),
        seedEnded({ userId: null }),
      ]);
      await Promise.all(runsEnded.map((run) => recordRunFinished(scope(), run.id)));

      const rows = await failureNotices();
      expect(rows.map((r) => r.recipientId).sort()).toEqual([admin.id, ctx.user.id].sort());
      expect(rows.map((r) => r.payload.failures)).toEqual([3, 3]);
    });

    it("keeps agents, spaces and recipients apart", async () => {
      const other = await createTestUser();
      await addOrgMember(ctx.orgId, other.id, "member");
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Space B" });
      await fail();
      await fail({ agent: "other-agent" });
      await fail({ spaceId: spaceB.id });
      await fail({ userId: other.id });

      expect((await failureNotices()).map((r) => r.payload.failures)).toEqual([1, 1, 1, 1]);
    });

    it("groups no run without an agent", async () => {
      for (let i = 0; i < 2; i++) {
        const run = await seedEnded();
        await db.update(runs).set({ packageId: null }).where(eq(runs.id, run.id));
        await recordRunFinished(scope(), run.id);
      }
      expect((await failureNotices()).map((r) => r.payload.failures)).toEqual([1, 1]);
    });

    it("starts a new notice once the last one is read", async () => {
      const first = await fail();
      await markRead(authHeaders(ctx), first.id);
      const second = await fail();

      const rows = await failureNotices();
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.runId === first.id)!.payload.failures).toBe(1);
      expect(rows.find((r) => r.runId === second.id)).toMatchObject({
        readAt: null,
        payload: { failures: 1 },
      });
    });

    it("leaves the unread notices written without a count as they are", async () => {
      const legacy = { packageId: "@notiforg/flaky", agent_name: null, status: "failed" as const };
      const before = await seedEnded();
      await db.insert(notifications).values({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        recipientType: "user",
        recipientId: ctx.user.id,
        type: "run_failed",
        runId: before.id,
        payload: legacy,
      });
      const run = await fail();

      const rows = await failureNotices();
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.runId === before.id)!.payload).toEqual(legacy);
      expect(rows.find((r) => r.runId === run.id)!.payload.failures).toBe(1);
    });

    it("counts a run once, its notice unread, moved to a later run or read", async () => {
      const first = await fail();
      await recordRunFinished(scope(), first.id);
      expect((await failureNotices()).map((r) => r.payload.failures)).toEqual([1]);

      const second = await fail();
      await recordRunFinished(scope(), first.id);
      expect(await failureNotices()).toMatchObject([
        { runId: second.id, payload: { failures: 2 } },
      ]);

      await markRead(authHeaders(ctx), second.id);
      await recordRunFinished(scope(), first.id);
      await recordRunFinished(scope(), second.id);
      expect(await failureNotices()).toHaveLength(1);
      expect(await bellCount(authHeaders(ctx))).toBe(0);
    });

    it("is read by opening the latest run, not an older one", async () => {
      const older = await fail();
      const latest = await fail();

      expect(await markRead(authHeaders(ctx), older.id)).toBe(204);
      expect(await bellCount(authHeaders(ctx))).toBe(1);

      expect(await markRead(authHeaders(ctx), latest.id)).toBe(204);
      expect(await bellCount(authHeaders(ctx))).toBe(0);
    });
  });

  // ─── Fan-out through the REAL finalizeRun path ──────────────
  //
  // The tests above call recordRunFinished directly. These drive the actual
  // terminal-run convergence (synthesiseFinalize → finalizeRun → CAS, with the
  // fan-out on the CAS transaction) so the wiring at run-event-ingestion.ts —
  // not just the fan-out function — is covered.

  describe("fan-out via finalizeRun", () => {
    async function seedRunningRun(agentName: string) {
      await seedAgent({
        id: `@notiforg/${agentName}`,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
      }).catch(() => {});
      const run = await seedRun({
        packageId: `@notiforg/${agentName}`,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        status: "running",
        userId: ctx.user.id,
      });
      // finalizeRun applies the zero-token heuristic — seed a non-zero usage so the run
      // stays `success` instead of being flipped to `failed`.
      await db
        .update(runs)
        .set({
          tokenUsage: { input_tokens: 10, output_tokens: 5 },
        })
        .where(eq(runs.id, run.id));
      return run;
    }

    it("a run finalized through finalizeRun creates exactly one read-state row for its actor", async () => {
      const run = await seedRunningRun("finalize-agent");

      await synthesiseFinalize(run.id, { status: "success" });

      // Run converged terminal via the CAS.
      const [row] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, run.id));
      expect(row!.status).toBe("success");

      // Exactly one read-state row for the actor, and no notification (success).
      expect(await rowsOf(run.id)).toHaveLength(1);
      expect(await notificationsOf(run.id)).toHaveLength(0);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([run.id]);
    });

    it("synthesiseFinalize answers true to the call that closed the run, false to a later one", async () => {
      const run = await seedRunningRun("finalize-verdict");

      expect(await synthesiseFinalize(run.id, { status: "success" })).toBe(true);
      expect(await synthesiseFinalize(run.id, { status: "failed" })).toBe(false);

      const [row] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, run.id));
      expect(row!.status).toBe("success");
    });

    it("the read state commits with the terminal status", async () => {
      const run = await seedRunningRun("finalize-atomic");
      // A deferred constraint trigger fires at COMMIT of the transaction that
      // closed the run, and aborts it unless that commit carries the read state.
      await db.execute(sql`
        CREATE FUNCTION finalize_probe_fn() RETURNS trigger AS $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM run_reads WHERE run_id = NEW.id) THEN
            RAISE EXCEPTION 'run closed without its read state';
          END IF;
          RETURN NULL;
        END $$ LANGUAGE plpgsql`);
      await db.execute(sql`
        CREATE CONSTRAINT TRIGGER finalize_probe_trg AFTER UPDATE ON runs
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        WHEN (OLD.sink_closed_at IS NULL AND NEW.sink_closed_at IS NOT NULL)
        EXECUTE FUNCTION finalize_probe_fn()`);
      try {
        await synthesiseFinalize(run.id, { status: "failed" });
      } finally {
        await db.execute(sql`DROP TRIGGER finalize_probe_trg ON runs`);
        await db.execute(sql`DROP FUNCTION finalize_probe_fn()`);
      }

      const [row] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, run.id));
      expect(row!.status).toBe("failed");
      expect(await rowsOf(run.id)).toHaveLength(1);
      expect(await notificationsOf(run.id)).toHaveLength(1);
    });

    it("a failing read-state write does not keep the run from finishing", async () => {
      const run = await seedRunningRun("finalize-isolated");
      await db.execute(
        sql`ALTER TABLE run_reads ADD CONSTRAINT run_reads_refuse_all CHECK (false) NOT VALID`,
      );
      try {
        await synthesiseFinalize(run.id, { status: "failed" });
      } finally {
        await db.execute(sql`ALTER TABLE run_reads DROP CONSTRAINT run_reads_refuse_all`);
      }

      const [row] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, run.id));
      expect(row!.status).toBe("failed");
      expect(await rowsOf(run.id)).toHaveLength(0);
      expect(await notificationsOf(run.id)).toHaveLength(0);
    });

    it("a run created already failed (a schedule's preflight refusal) is unread and notified", async () => {
      await seedAgent({ id: "@notiforg/preflight", orgId: ctx.orgId, createdBy: ctx.user.id });
      const runId = `run_${crypto.randomUUID()}`;

      await createFailedRun(
        scope(),
        runId,
        "@notiforg/preflight",
        { type: "user", id: ctx.user.id },
        "Package not found",
      );

      expect(await unreadRunIds(authHeaders(ctx))).toEqual([runId]);
      expect(await notificationsOf(runId)).toHaveLength(1);
    });

    it("a re-finalize (idempotent CAS) does not create a second row", async () => {
      const run = await seedRunningRun("finalize-twice");

      await synthesiseFinalize(run.id, { status: "success" });
      // Second finalize is a CAS no-op (sink already closed) → no fan-out re-run.
      await synthesiseFinalize(run.id, { status: "success" });

      expect(await rowsOf(run.id)).toHaveLength(1);
    });
  });

  // ─── PUT /api/runs/{id}/read ────────────────────────────────

  describe("PUT /api/runs/{id}/read", () => {
    it("marks the caller's run read (count drops)", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id } });

      expect(await markRead(authHeaders(ctx), run.id)).toBe(204);
      expect(await unreadCount(authHeaders(ctx))).toBe(0);
    });

    it("is idempotent — a second ack still answers 204", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id } });
      const h = authHeaders(ctx);

      expect(await markRead(h, run.id)).toBe(204);
      expect(await markRead(h, run.id)).toBe(204);
      expect(await unreadCount(h)).toBe(0);
    });

    it("also marks the run's failure notification read (the bell count drops)", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id }, status: "failed" });
      expect(await bellCount(authHeaders(ctx))).toBe(1);

      expect(await markRead(authHeaders(ctx), run.id)).toBe(204);

      expect(await bellCount(authHeaders(ctx))).toBe(0);
      expect((await notificationsOf(run.id))[0]!.readAt).not.toBeNull();
    });

    it("reads the failure notice and leaves the agent's message of the same run unread", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id }, status: "failed" });
      await createAgentMessageNotifications(scope(), run, [{ type: "user", id: ctx.user.id }], {
        title: "t",
        message: "m",
      });
      expect(await bellCount(authHeaders(ctx))).toBe(2);

      expect(await markRead(authHeaders(ctx), run.id)).toBe(204);

      const rows = await notificationsOf(run.id);
      expect(rows.find((r) => r.type === "run_failed")!.readAt).not.toBeNull();
      expect(rows.find((r) => r.type === "agent_message")!.readAt).toBeNull();
    });

    it("leaves an inline run's `agent_message` unread", async () => {
      const inlineId = `@inline/r-${crypto.randomUUID()}`;
      await seedAgent({ id: inlineId, orgId: ctx.orgId, createdBy: ctx.user.id, ephemeral: true });
      const run = await seedRun({
        packageId: inlineId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        status: "running",
        userId: ctx.user.id,
      });
      await createAgentMessageNotifications(scope(), run, [{ type: "user", id: ctx.user.id }], {
        title: "t",
        message: "m",
      });
      expect(await bellCount(authHeaders(ctx))).toBe(1);

      expect(await markRead(authHeaders(ctx), run.id)).toBe(204);

      expect(await bellCount(authHeaders(ctx))).toBe(1);
    });

    it("leaves another run's notification unread", async () => {
      const a = await seedFinishedRun({
        agentName: "fa",
        actor: { userId: ctx.user.id },
        status: "failed",
      });
      await seedFinishedRun({ agentName: "fb", actor: { userId: ctx.user.id }, status: "failed" });

      await markRead(authHeaders(ctx), a.id);
      expect(await bellCount(authHeaders(ctx))).toBe(1);
    });

    it("is an idempotent ack for an unknown run (204, never 404)", async () => {
      expect(await markRead(authHeaders(ctx), "run_does_not_exist")).toBe(204);
    });

    it("is a no-op for a non-recipient (204, owner stays unread)", async () => {
      const userB = await createTestUser();
      await addOrgMember(ctx.orgId, userB.id, "member");
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id } });

      expect(await markRead(headersFor(userB), run.id)).toBe(204);
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });

    it("a member marking another member's run does not touch it", async () => {
      const userB = await createTestUser();
      await addOrgMember(ctx.orgId, userB.id);

      // A run owned by user A → only A holds read state.
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id } });

      // User B (same org) cannot mark A's run — a silent no-op, A stays unread.
      expect(await markRead(headersFor(userB), run.id)).toBe(204);
      expect((await rowsOf(run.id))[0]!.readAt).toBeNull();
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });
  });

  // ─── Per-user read isolation ───────────

  describe("per-user read isolation", () => {
    it("A marking a fanned-out run read leaves B's unread", async () => {
      const userB = await createTestUser();
      // Both admins so the actor-less run fans out to each of them.
      await addOrgMember(ctx.orgId, userB.id, "admin");

      // Actor-less run → one row each for A (owner) and B (admin).
      const run = await seedFinishedRun({ agentName: "iso-agent", actor: "schedule" });
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
      expect(await unreadCount(headersFor(userB))).toBe(1);

      // A marks their own copy read.
      expect(await markRead(authHeaders(ctx), run.id)).toBe(204);

      // A is now read, B is still unread.
      expect(await unreadCount(authHeaders(ctx))).toBe(0);
      expect(await unreadCount(headersFor(userB))).toBe(1);
    });
  });

  // ─── PUT /api/runs/read-all ─────────────────────────────────

  describe("PUT /api/runs/read-all", () => {
    describeRequiresPostgres("concurrent finalization", () => {
      /** `late` finishes while a read-all, its snapshot taken, waits on the row of `existing`. */
      async function readAllWhileAnotherRunFails(lateAgentName: string) {
        const opts = { actor: { userId: ctx.user.id }, status: "failed" } as const;
        const existing = await seedFinishedRun({ ...opts, agentName: "existing" });
        let pending: Promise<Response> | undefined;
        const late = await db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT 1 FROM ${runReads} WHERE ${runReads.runId} = ${existing.id} FOR UPDATE`,
          );
          pending = readAll(authHeaders(ctx));
          await waitsOn(await backendPid(tx));
          return seedFinishedRun({ ...opts, agentName: lateAgentName });
        });
        expect((await pending)?.status).toBe(200);
        expect((await rowsOf(existing.id))[0]!.readAt).not.toBeNull();
        expect((await rowsOf(late.id))[0]!.readAt).toBeNull();
        expect((await notificationsOf(late.id))[0]!.readAt).toBeNull();
      }

      it("leaves both the new run and its failure notice unread", async () => {
        await readAllWhileAnotherRunFails("late");
      });

      it("leaves the notice unread when the new failure is the same agent's", async () => {
        await readAllWhileAnotherRunFails("existing");
      });
    });

    it("marks only the caller's runs read", async () => {
      const userB = await createTestUser();
      // Admin so the actor-less run fans out to B too.
      await addOrgMember(ctx.orgId, userB.id, "admin");
      await seedFinishedRun({ agentName: "all-agent", actor: "schedule" });

      const res = await readAll(authHeaders(ctx));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { updated_count: number }).updated_count).toBe(1);

      expect(await unreadCount(authHeaders(ctx))).toBe(0);
      // B's copy is untouched.
      expect(await unreadCount(headersFor(userB))).toBe(1);
    });

    it("also marks every failure notification of the caller read", async () => {
      await seedFinishedRun({ agentName: "ra1", actor: { userId: ctx.user.id }, status: "failed" });
      await seedFinishedRun({
        agentName: "ra2",
        actor: { userId: ctx.user.id },
        status: "timeout",
      });
      expect(await bellCount(authHeaders(ctx))).toBe(2);

      await readAll(authHeaders(ctx));

      expect(await bellCount(authHeaders(ctx))).toBe(0);
    });

    it("leaves the messages agents sent unread", async () => {
      const run = await seedFinishedRun({ agentName: "ra-msg", actor: { userId: ctx.user.id } });
      await createAgentMessageNotifications(scope(), run, [{ type: "user", id: ctx.user.id }], {
        title: "t",
        message: "m",
      });

      await readAll(authHeaders(ctx));

      expect(await unreadCount(authHeaders(ctx))).toBe(0);
      expect(await bellCount(authHeaders(ctx))).toBe(1);
    });

    it("returns 0 when nothing is unread", async () => {
      const res = await readAll(authHeaders(ctx));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { updated_count: number }).updated_count).toBe(0);
    });

    it("counts only the still-unread runs", async () => {
      const first = await seedFinishedRun({ agentName: "mix1", actor: { userId: ctx.user.id } });
      await seedFinishedRun({ agentName: "mix2", actor: { userId: ctx.user.id } });
      // Mark one of the two read up front.
      await markRead(authHeaders(ctx), first.id);

      const res = await readAll(authHeaders(ctx));
      expect(res.status).toBe(200);
      // Only the remaining unread one is flipped.
      expect(((await res.json()) as { updated_count: number }).updated_count).toBe(1);
      expect(await unreadCount(authHeaders(ctx))).toBe(0);
    });
  });

  // ─── Per-agent unread counts (`unread_count` on GET /api/agents) ──

  describe("GET /api/agents unread_count", () => {
    async function countsByAgent(headers: Record<string, string>): Promise<Record<string, number>> {
      const res = await app.request("/api/agents", { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Array<{ id: string; unread_count: number }> };
      return Object.fromEntries(body.data.map((a) => [a.id, a.unread_count]));
    }

    it("groups unread runs by agent", async () => {
      await seedFinishedRun({ agentName: "agent-a", actor: { userId: ctx.user.id } });
      await seedFinishedRun({ agentName: "agent-a", actor: { userId: ctx.user.id } });
      await seedFinishedRun({ agentName: "agent-b", actor: { userId: ctx.user.id } });

      const counts = await countsByAgent(authHeaders(ctx));
      expect(counts["@notiforg/agent-a"]).toBe(2);
      expect(counts["@notiforg/agent-b"]).toBe(1);
    });

    it("excludes runs already marked read", async () => {
      const first = await seedFinishedRun({ agentName: "cba", actor: { userId: ctx.user.id } });
      await seedFinishedRun({ agentName: "cba", actor: { userId: ctx.user.id } });
      // Mark one of the two read → the unread group must drop to 1.
      await markRead(authHeaders(ctx), first.id);

      const counts = await countsByAgent(authHeaders(ctx));
      expect(counts["@notiforg/cba"]).toBe(1);
    });

    it("counts only the runs the caller may still open, like the Runs badge", async () => {
      const admin = await createTestUser();
      await addOrgMember(ctx.orgId, admin.id, "admin");
      await seedFinishedRun({ agentName: "demoted", actor: "schedule" });
      expect((await countsByAgent(headersFor(admin)))["@notiforg/demoted"]).toBe(1);

      // Demoted: the actor-less run is no longer readable, its row remains.
      await db
        .update(organizationMembers)
        .set({ role: "member" })
        .where(
          and(eq(organizationMembers.orgId, ctx.orgId), eq(organizationMembers.userId, admin.id)),
        );

      expect((await countsByAgent(headersFor(admin)))["@notiforg/demoted"] ?? 0).toBe(0);
      expect(await unreadCount(headersFor(admin))).toBe(0);
    });

    it("is scoped to the caller — another member's unread runs do not count", async () => {
      await seedFinishedRun({ agentName: "mine", actor: { userId: ctx.user.id } });
      const userB = await createTestUser();
      await addOrgMember(ctx.orgId, userB.id, "admin");

      expect((await countsByAgent(headersFor(userB)))["@notiforg/mine"] ?? 0).toBe(0);
    });

    it("skips read-state rows whose run carries no packageId", async () => {
      await seedFinishedRun({ agentName: "has-agent", actor: { userId: ctx.user.id } });
      // A run whose agent is gone (`packageId: null`), unread by the caller.
      const orphan = await seedRun({
        packageId: "@notiforg/has-agent",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        status: "success",
        userId: ctx.user.id,
      });
      // What deleting the agent leaves behind (`ON DELETE SET NULL`).
      await db.update(runs).set({ packageId: null }).where(eq(runs.id, orphan.id));
      await recordRunFinished(scope(), orphan.id);
      expect(await rowsOf(orphan.id)).toHaveLength(1);

      const counts = await countsByAgent(authHeaders(ctx));
      expect(counts["@notiforg/has-agent"]).toBe(1);
      // The null-packageId row is surfaced under no key at all.
      expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(1);
    });

    it("counts run read state only — a connection notice's `packageId` is not a run", async () => {
      await seedFinishedRun({ agentName: "shared", actor: { userId: ctx.user.id } });
      await db.insert(notifications).values({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        recipientType: "user",
        recipientId: ctx.user.id,
        type: "credential_needs_reconnection",
        payload: {
          packageId: "@notiforg/shared",
          integration_name: "A",
          label: "work",
          cause: "refresh_token_revoked",
        },
      });

      const counts = await countsByAgent(authHeaders(ctx));
      expect(counts["@notiforg/shared"]).toBe(1);
    });
  });

  // ─── Tenant isolation ───────────────────────────────────────

  describe("org isolation", () => {
    it("a run's read state in another org is invisible", async () => {
      await seedFinishedRun({ actor: { userId: ctx.user.id } });

      const otherCtx = await createTestContext({ orgSlug: "othernotiforg" });
      expect(await unreadCount(authHeaders(otherCtx))).toBe(0);
    });

    it("a mark from another org leaves the run unread for its recipient", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id } });

      const otherCtx = await createTestContext({ orgSlug: "wrongorg" });
      // An idempotent ack: 204, but it reaches no row of another org.
      expect(await markRead(authHeaders(otherCtx), run.id)).toBe(204);
      // Untouched for the real recipient.
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });
  });

  describe("cross-space isolation", () => {
    it("a run's read state in space A is invisible from space B in the same org", async () => {
      await seedFinishedRun({ actor: { userId: ctx.user.id } }); // space = ctx.defaultSpaceId
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Space B" });
      const headersB = {
        Cookie: ctx.cookie,
        "X-Org-Id": ctx.orgId,
        "X-Space-Id": spaceB.id,
      };

      expect(await unreadCount(headersB)).toBe(0);
      // …still visible in space A.
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });

    it("read-all in space B does not clear space A", async () => {
      await seedFinishedRun({ actor: { userId: ctx.user.id } });
      const spaceB = await seedSpace({ orgId: ctx.orgId, name: "Space B" });

      const res = await readAll({
        Cookie: ctx.cookie,
        "X-Org-Id": ctx.orgId,
        "X-Space-Id": spaceB.id,
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { updated_count: number }).updated_count).toBe(0);
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });
  });

  // ─── recordRunFinished edge cases ──────────────────────

  describe("recordRunFinished edge cases", () => {
    it("records nothing for an unknown run id and never throws (best-effort contract)", async () => {
      await recordRunFinished(scope(), "run_does_not_exist");
      expect(await rowsOf("run_does_not_exist")).toHaveLength(0);
    });

    it("positively creates exactly one row for the end-user recipient", async () => {
      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        name: "EU positive",
      });
      const run = await seedFinishedRun({ agentName: "eu-pos", actor: { endUserId: eu.id } });

      const rows = await rowsOf(run.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.recipientType).toBe("end_user");
      expect(rows[0]!.recipientId).toBe(eu.id);
    });

    it("creates no row and no notification for an inline/ephemeral run (foreground, relayed to trigger)", async () => {
      const inlineId = `@inline/r-${crypto.randomUUID()}`;
      await seedAgent({ id: inlineId, orgId: ctx.orgId, createdBy: ctx.user.id, ephemeral: true });
      const run = await seedRun({
        packageId: inlineId,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        status: "failed",
        userId: ctx.user.id,
      });

      await recordRunFinished(scope(), run.id);

      expect(await rowsOf(run.id)).toHaveLength(0);
      expect(await notificationsOf(run.id)).toHaveLength(0);
      expect(await unreadCount(authHeaders(ctx))).toBe(0);
    });

    it("creates no row and no notification for a named agent's run a conversation launched", async () => {
      const sessionId = `chs_${crypto.randomUUID()}`;
      await db
        .insert(chatSessions)
        .values({ id: sessionId, orgId: ctx.orgId, userId: ctx.user.id });
      const outside = await seedFinishedRun({
        agentName: "chat-agent",
        actor: { userId: ctx.user.id },
        status: "failed",
      });
      const fromChat = await seedRun({
        packageId: outside.packageId!,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        status: "failed",
        userId: ctx.user.id,
      });
      await db.update(runs).set({ originChatSessionId: sessionId }).where(eq(runs.id, fromChat.id));

      await recordRunFinished(scope(), fromChat.id);

      expect(await rowsOf(fromChat.id)).toHaveLength(0);
      expect(await notificationsOf(fromChat.id)).toHaveLength(0);
      // The same agent's run launched outside a conversation stays unread and announced.
      expect(await rowsOf(outside.id)).toHaveLength(1);
      expect(await notificationsOf(outside.id)).toHaveLength(1);
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });

    it("creates no row and no notification for a child run: its tree's root is what is told", async () => {
      const root = await seedFinishedRun({
        agentName: "lead",
        actor: { userId: ctx.user.id },
        status: "failed",
      });
      const launched = (over: Partial<Parameters<typeof seedRun>[0]>) =>
        seedRun({
          packageId: root.packageId!,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          originRunId: root.id,
          ...over,
        });
      for (const status of ["success", "input_required", "failed", "timeout"] as const) {
        const child = await launched({ status, rootRunId: root.id });
        await recordRunFinished(scope(), child.id);
        expect(await rowsOf(child.id)).toHaveLength(0);
        expect(await notificationsOf(child.id)).toHaveLength(0);
      }
      expect(await rowsOf(root.id)).toHaveLength(1);
      expect(await notificationsOf(root.id)).toHaveLength(1);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([root.id]);
      expect(await bellCount(authHeaders(ctx))).toBe(1);

      // Launched by a run through the MCP server: it belongs to no tree, and nobody else is told.
      const viaMcp = await launched({ status: "failed" });
      await recordRunFinished(scope(), viaMcp.id);
      expect(await rowsOf(viaMcp.id)).toHaveLength(1);
      expect(await notificationsOf(viaMcp.id)).toHaveLength(1);
    });
  });

  // ─── A conversation held with runs (`previous_response_id`) ──

  describe("the messages of a conversation", () => {
    let minute: number;
    /** The conversation of each run, by its id. */
    let conversations: Map<string, string>;
    beforeEach(async () => {
      await seedAgent({ id: "@notiforg/talker", orgId: ctx.orgId });
      minute = 0;
      conversations = new Map();
    });

    type Row = Partial<Parameters<typeof seedRun>[0]>;
    /** A run of the owner's, a minute after the one before, in the conversation it continues. */
    async function started({ previousRunId, ...row }: Row = {}): Promise<string> {
      const conversationId = previousRunId && conversations.get(previousRunId);
      const run = await seedRun({
        packageId: "@notiforg/talker",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        status: "success",
        userId: ctx.user.id,
        startedAt: new Date(Date.UTC(2026, 11, 1, 10, minute++)),
        previousRunId,
        conversationId,
        ...row,
      });
      conversations.set(run.id, conversationId ?? run.id);
      return run.id;
    }

    /** One that finished, told as it is live. */
    async function finished(row: Row = {}): Promise<string> {
      const id = await started(row);
      await recordRunFinished(scope(), id);
      return id;
    }

    async function inChat(): Promise<{ originChatSessionId: string }> {
      const id = `chs_${crypto.randomUUID()}`;
      await db.insert(chatSessions).values({ id, orgId: ctx.orgId, userId: ctx.user.id });
      return { originChatSessionId: id };
    }

    it("reads the earlier ones when a later one finishes, and no other run", async () => {
      const alone = await finished();
      const opener = await finished();
      const second = await finished({ previousRunId: opener });
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([second, alone]);
      const third = await finished({ previousRunId: second });
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([third, alone]);
    });

    it("leaves unread the messages of another branch, whichever finishes or is opened first", async () => {
      const opener = await finished();
      const long = await started({ previousRunId: opener });
      const branch = await finished({ previousRunId: opener });
      const next = await finished({ previousRunId: branch });
      await recordRunFinished(scope(), long);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([next, long]);
      expect(await markRead(authHeaders(ctx), next)).toBe(204);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([long]);
      expect(await markRead(authHeaders(ctx), long)).toBe(204);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([]);
    });

    it("reads with a message those before it, and none after", async () => {
      const opener = await finished();
      const second = await finished({ previousRunId: opener });
      const third = await finished({ previousRunId: second });
      await db.update(runReads).set({ readAt: null });
      expect(await markRead(authHeaders(ctx), second)).toBe(204);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([third]);
    });

    it("keeps the failure notice of an earlier message, however that one was read", async () => {
      const failed = await finished({ status: "failed" });
      const second = await finished({ previousRunId: failed });
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([second]);
      expect(await bellCount(authHeaders(ctx))).toBe(1);
      expect(await markRead(authHeaders(ctx), second)).toBe(204);
      expect(await bellCount(authHeaders(ctx))).toBe(1);
      expect(await markRead(authHeaders(ctx), failed)).toBe(204);
      expect(await bellCount(authHeaders(ctx))).toBe(0);
    });

    it("reads with read-all the failure notice of a message its conversation read already", async () => {
      const admin = await createTestUser();
      await addOrgMember(ctx.orgId, admin.id, "admin");
      const failed = await finished({ status: "failed", userId: null });
      await finished({ previousRunId: failed, userId: null });
      expect(await bellCount(authHeaders(ctx))).toBe(1);
      const res = await readAll(authHeaders(ctx));
      // The runs it read: the failed one was read before.
      expect(await res.json()).toEqual({ updated_count: 1 });
      expect(await bellCount(authHeaders(ctx))).toBe(0);
      expect(await bellCount(headersFor(admin))).toBe(1);
    });

    it("reads the earlier ones when the chat continues it, though that run records nothing", async () => {
      const opener = await finished();
      const fromChat = await finished({ previousRunId: opener, ...(await inChat()) });
      expect(await rowsOf(fromChat)).toHaveLength(0);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([]);
    });

    it("leaves them when a run's child continues it: nobody but its parent is told", async () => {
      const lead = await finished();
      const opener = await finished();
      await finished({ previousRunId: opener, rootRunId: lead, originRunId: lead });
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([opener, lead]);
    });

    it("reads them for every admin of a run without an actor", async () => {
      const admin = await createTestUser();
      await addOrgMember(ctx.orgId, admin.id, "admin");
      const opener = await finished({ userId: null });
      const second = await finished({ userId: null, previousRunId: opener });
      for (const headers of [authHeaders(ctx), headersFor(admin)]) {
        expect(await unreadRunIds(headers)).toEqual([second]);
      }
      const third = await finished({ userId: admin.id, previousRunId: second });
      expect(await unreadRunIds(headersFor(admin))).toEqual([third]);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([second]);
      expect(await markRead(headersFor(admin), third)).toBe(204);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([second]);
    });

    it("counts one in an exchange followed in order, and one for each branch left unread", async () => {
      await seedSpacePackage(ctx.defaultSpaceId, "@notiforg/talker");
      /** The badge of the space and of the organization, which list what they count, and the agent's. */
      const counts = async () => {
        const headers = authHeaders(ctx);
        const lists = [];
        for (const path of ["/api/runs", `/api/orgs/${ctx.orgId}/runs`]) {
          const unread = await app.request(`${path}?unread=true`, { headers });
          const { data, total } = (await unread.json()) as { data: unknown[]; total: number };
          expect(data).toHaveLength(total);
          lists.push(total);
        }
        const agents = await app.request("/api/agents", { headers });
        const { data } = (await agents.json()) as { data: { id: string; unread_count: number }[] };
        return [...lists, data.find(({ id }) => id === "@notiforg/talker")!.unread_count];
      };
      const opener = await finished();
      const left = await finished({ previousRunId: opener });
      expect(await counts()).toEqual([1, 1, 1]);
      const right = await finished({ previousRunId: opener });
      expect(await counts()).toEqual([2, 2, 2]);
      expect(await markRead(authHeaders(ctx), right)).toBe(204);
      expect(await counts()).toEqual([1, 1, 1]);
      expect(await unreadRunIds(authHeaders(ctx))).toEqual([left]);
    });
  });

  // ─── end-user recipient mark path (polymorphic actorMatch) ──
  //
  // The recipient filter matches both recipientType and recipientId, so an
  // end-user marks only end-user rows and a dashboard user never matches an
  // end-user row (and vice-versa) — even when the two ids share a value.

  describe("end-user recipient mark path", () => {
    const readAtOf = async (runId: string): Promise<Date | null> =>
      (await rowsOf(runId))[0]!.readAt;

    it("an end-user actor marks their own run read", async () => {
      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        name: "EU mark",
      });
      const run = await seedFinishedRun({ agentName: "eu-mark", actor: { endUserId: eu.id } });
      expect(await readAtOf(run.id)).toBeNull();

      await markRunRead(scope(), run.id, { type: "end_user", id: eu.id });
      expect(await readAtOf(run.id)).not.toBeNull();
    });

    it("a dashboard user does NOT match an end-user's read-state row", async () => {
      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        name: "EU isolated",
      });
      const run = await seedFinishedRun({ agentName: "eu-iso", actor: { endUserId: eu.id } });

      // Same id value passed under the wrong actor type must not clear the row.
      await markRunRead(scope(), run.id, { type: "user", id: eu.id });
      expect(await readAtOf(run.id)).toBeNull();
    });
  });

  // ─── recipient NOT NULL (polymorphic recipient integrity) ───

  describe("recipient columns are NOT NULL", () => {
    // The polymorphic recipient is two plain NOT NULL columns — no XOR CHECK to
    // maintain. The schema types make both required at compile time; this is
    // the DB-level guard that a raw insert omitting recipient_id is rejected
    // (SQLSTATE 23502), so the integrity does not rest on the TS layer alone.
    async function expectNotNullViolation(p: Promise<unknown>, column: string): Promise<void> {
      let err: unknown;
      try {
        await p;
      } catch (e) {
        err = e;
      }
      expect(err, "expected the insert to be rejected by NOT NULL").toBeDefined();
      const cause = (err as { cause?: { message?: string } })?.cause;
      const detail = String(cause?.message ?? cause ?? (err as Error)?.message ?? err);
      // 23502 = not_null_violation; the column name surfaces in the message.
      expect(detail).toContain(column);
    }

    it("rejects a row with no recipient_id", async () => {
      await expectNotNullViolation(
        db.execute(
          sql`INSERT INTO notifications (org_id, space_id, recipient_type, type)
              VALUES (${ctx.orgId}, ${ctx.defaultSpaceId}, 'user', 'run_failed')`,
        ),
        "recipient_id",
      );
    });

    it("rejects a row with no recipient_type", async () => {
      await expectNotNullViolation(
        db.execute(
          sql`INSERT INTO notifications (org_id, space_id, recipient_id, type)
              VALUES (${ctx.orgId}, ${ctx.defaultSpaceId}, ${ctx.user.id}, 'run_failed')`,
        ),
        "recipient_type",
      );
    });

    it("run_reads rejects a row with no recipient_id, and an unknown recipient_type", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id } });
      await expectNotNullViolation(
        db.execute(
          sql`INSERT INTO run_reads (run_id, org_id, space_id, recipient_type)
              VALUES (${run.id}, ${ctx.orgId}, ${ctx.defaultSpaceId}, 'user')`,
        ),
        "recipient_id",
      );
      let err: unknown;
      try {
        await db.execute(
          sql`INSERT INTO run_reads (run_id, org_id, space_id, recipient_type, recipient_id)
              VALUES (${run.id}, ${ctx.orgId}, ${ctx.defaultSpaceId}, 'robot', ${ctx.user.id})`,
        );
      } catch (e) {
        err = e;
      }
      expect(err, "expected the insert to be rejected by the CHECK").toBeDefined();
      const cause = (err as { cause?: { message?: string } })?.cause;
      expect(String(cause?.message ?? (err as Error)?.message)).toContain(
        "run_reads_recipient_type_valid",
      );
    });

    it("rejects an unknown recipient_type via the CHECK (not just the TS union)", async () => {
      let err: unknown;
      try {
        await db.execute(
          sql`INSERT INTO notifications (org_id, space_id, recipient_type, recipient_id, type)
              VALUES (${ctx.orgId}, ${ctx.defaultSpaceId}, 'robot', ${ctx.user.id}, 'run_failed')`,
        );
      } catch (e) {
        err = e;
      }
      expect(err, "expected the insert to be rejected by the CHECK").toBeDefined();
      const cause = (err as { cause?: { message?: string } })?.cause;
      const detail = String(cause?.message ?? cause ?? (err as Error)?.message ?? err);
      expect(detail).toContain("notifications_recipient_type_valid");
    });
  });

  // ─── recipient cleanup on deletion (replaces FK cascade) ────
  //
  // The polymorphic recipientId carries no foreign key, so deleting a
  // user/end-user does not cascade their rows. The deletion sites
  // (deleteEndUser, removeMember) clean them up explicitly — covered here.

  describe("recipient cleanup on deletion", () => {
    /** Read-state rows plus bell notifications held by one recipient. */
    const countForRecipient = async (type: "user" | "end_user", id: string): Promise<number> => {
      const reads = await db
        .select({ id: runReads.runId })
        .from(runReads)
        .where(and(eq(runReads.recipientType, type), eq(runReads.recipientId, id)));
      const bell = await db
        .select({ id: notifications.id })
        .from(notifications)
        .where(and(eq(notifications.recipientType, type), eq(notifications.recipientId, id)));
      return reads.length + bell.length;
    };

    it("deleteEndUser removes the end-user's read-state rows and notifications", async () => {
      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        name: "EU cleanup",
      });
      // Rows on a run the end-user did NOT launch: only the explicit cleanup
      // (not the end-user's runs cascading) can remove them — proves the
      // delete is real.
      const run = await seedFinishedRun({
        agentName: "eu-cleanup",
        actor: { userId: ctx.user.id },
      });
      await db.insert(runReads).values({
        runId: run.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        recipientType: "end_user",
        recipientId: eu.id,
      });
      await db.insert(notifications).values({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        recipientType: "end_user",
        recipientId: eu.id,
        type: "run_failed",
        payload: { packageId: null, agent_name: null, status: "failed" },
      });
      expect(await countForRecipient("end_user", eu.id)).toBe(2);

      await deleteEndUser(scope(), eu.id);
      expect(await countForRecipient("end_user", eu.id)).toBe(0);
      // The launcher's own row on that run is untouched.
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });

    it("removeMember removes the departing member's rows, leaving others", async () => {
      const userB = await createTestUser();
      await addOrgMember(ctx.orgId, userB.id, "admin");
      // Actor-less failed run → a read-state row and a notification each for
      // the owner (A) and admin (B).
      await seedFinishedRun({ agentName: "cleanup-agent", actor: "schedule", status: "failed" });
      expect(await countForRecipient("user", userB.id)).toBe(2);
      expect(await countForRecipient("user", ctx.user.id)).toBe(2);

      await removeMember(ctx.orgId, userB.id, { userId: ctx.user.id, firstPartySession: true });

      // B's rows are gone; A (still a member) keeps theirs.
      expect(await countForRecipient("user", userB.id)).toBe(0);
      expect(await countForRecipient("user", ctx.user.id)).toBe(2);
    });

    it("removeMember leaves end-user rows intact (cleanup is recipient-typed)", async () => {
      const eu = await seedEndUser({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        name: "EU survives",
      });
      await seedFinishedRun({ agentName: "eu-survive", actor: { endUserId: eu.id } });

      const userB = await createTestUser();
      await addOrgMember(ctx.orgId, userB.id, "admin");
      await seedFinishedRun({ agentName: "member-run", actor: "schedule" });
      expect(await countForRecipient("user", userB.id)).toBe(1);

      await removeMember(ctx.orgId, userB.id, { userId: ctx.user.id, firstPartySession: true });

      // The member's row is cleaned; the end-user (same id-space, different
      // recipientType) is untouched — proves the delete filters on type.
      expect(await countForRecipient("user", userB.id)).toBe(0);
      expect(await countForRecipient("end_user", eu.id)).toBe(1);
    });
  });

  // ─── Per-recipient `unread` flag on enriched runs (badge source) ──
  //
  // The run-list / schedule-card unread badges read `EnrichedRun.unread`,
  // derived from the `run_reads` table for the requesting actor.
  // No `runs.notifiedAt` / `runs.readAt` columns exist any more — `run_reads`
  // is the single source of read-state.

  describe("enriched run `unread` flag", () => {
    const unreadOf = async (
      headers: Record<string, string>,
      runId: string,
    ): Promise<boolean | undefined> => {
      const res = await app.request("/api/runs", { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Array<{ id: string; unread: boolean }> };
      return body.data.find((r) => r.id === runId)?.unread;
    };

    it("is true while the recipient's run is unread, false after mark", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id } });
      expect(await unreadOf(authHeaders(ctx), run.id)).toBe(true);

      await markRead(authHeaders(ctx), run.id);
      expect(await unreadOf(authHeaders(ctx), run.id)).toBe(false);
    });

    it("is per-recipient — A marking read does not clear B's unread flag", async () => {
      const userB = await createTestUser();
      await addOrgMember(ctx.orgId, userB.id, "admin");
      // Actor-less run → one row each for A (owner) and B (admin).
      const run = await seedFinishedRun({ agentName: "unread-iso", actor: "schedule" });

      expect(await unreadOf(authHeaders(ctx), run.id)).toBe(true);
      expect(await unreadOf(headersFor(userB), run.id)).toBe(true);

      await markRead(authHeaders(ctx), run.id);

      expect(await unreadOf(authHeaders(ctx), run.id)).toBe(false);
      expect(await unreadOf(headersFor(userB), run.id)).toBe(true);
    });
  });

  // ─── GET /api/runs?unread= ──────────────────────────────────

  describe("GET /api/runs?unread=", () => {
    it("lists only the runs the caller has not read, `total` is the unread count", async () => {
      const first = await seedFinishedRun({ agentName: "u1", actor: { userId: ctx.user.id } });
      const second = await seedFinishedRun({ agentName: "u2", actor: { userId: ctx.user.id } });
      await markRead(authHeaders(ctx), first.id);

      expect(await unreadRunIds(authHeaders(ctx))).toEqual([second.id]);
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });

    it("unread=false accepts the value and narrows nothing", async () => {
      const read = await seedFinishedRun({ agentName: "r1", actor: { userId: ctx.user.id } });
      await seedFinishedRun({ agentName: "r2", actor: { userId: ctx.user.id } });
      await markRead(authHeaders(ctx), read.id);

      const res = await app.request("/api/runs?unread=false", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Array<{ id: string }>; total: number };
      expect(body.data).toHaveLength(2);
      expect(body.total).toBe(2);
    });

    it("refuses any other value with 400", async () => {
      const res = await app.request("/api/runs?unread=maybe", { headers: authHeaders(ctx) });
      expect(res.status).toBe(400);
    });

    it("paginates the unread list (limit + startingAfter) with `total` of every unread run", async () => {
      for (let i = 0; i < 3; i++) {
        await seedFinishedRun({ agentName: `pg-${i}`, actor: { userId: ctx.user.id } });
      }
      const first = await app.request("/api/runs?unread=true&limit=2", {
        headers: authHeaders(ctx),
      });
      const page1 = (await first.json()) as { data: { id: string }[]; hasMore: boolean };
      expect(page1.hasMore).toBe(true);
      const res = await app.request(
        `/api/runs?unread=true&limit=2&startingAfter=${page1.data[1]!.id}`,
        { headers: authHeaders(ctx) },
      );
      const body = (await res.json()) as { data: unknown[]; total: number; hasMore: boolean };
      expect(body.data).toHaveLength(1);
      expect(body.hasMore).toBe(false);
      expect(body.total).toBe(3);
    });
  });

  // ─── GET /api/runs (org runs, ?user=me filter) ──

  describe("GET /api/runs", () => {
    it("returns empty list when no runs exist", async () => {
      const res = await app.request("/api/runs", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: unknown[]; total: number };
      expect(body.data).toHaveLength(0);
      expect(body.total).toBe(0);
    });

    it("returns all org runs including other members by default", async () => {
      const otherUser = await createTestUser();
      await addOrgMember(ctx.orgId, otherUser.id);
      await seedAgent({ id: "@notiforg/shared-agent", orgId: ctx.orgId, createdBy: ctx.user.id });
      await seedRun({
        packageId: "@notiforg/shared-agent",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "success",
      });
      await seedRun({
        packageId: "@notiforg/shared-agent",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: otherUser.id,
        status: "success",
      });

      const res = await app.request("/api/runs", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: unknown[]; total: number };
      expect(body.data).toHaveLength(2);
      expect(body.total).toBe(2);
    });

    it("filters to current user only with ?user=me", async () => {
      const otherUser = await createTestUser();
      await addOrgMember(ctx.orgId, otherUser.id);
      await seedAgent({ id: "@notiforg/filter-agent", orgId: ctx.orgId, createdBy: ctx.user.id });
      await seedRun({
        packageId: "@notiforg/filter-agent",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "success",
      });
      await seedRun({
        packageId: "@notiforg/filter-agent",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: otherUser.id,
        status: "success",
      });

      const res = await app.request("/api/runs?user=me", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { userId: string }[]; total: number };
      expect(body.data).toHaveLength(1);
      expect(body.total).toBe(1);
      expect(body.data[0]!.userId).toBe(ctx.user.id);
    });

    it("pages through runs sharing a timestamp with PostgreSQL microsecond precision", async () => {
      await seedAgent({ id: "@notiforg/page-agent", orgId: ctx.orgId, createdBy: ctx.user.id });
      for (let i = 0; i < 5; i++) {
        await seedRun({
          packageId: "@notiforg/page-agent",
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          status: "success",
        });
      }

      // The DB default can produce a timestamp that a JavaScript Date cannot represent.
      await db
        .update(runs)
        .set({ startedAt: sql`'2026-01-01T00:00:00.123456Z'::timestamptz` })
        .where(eq(runs.orgId, ctx.orgId));

      const seen: string[] = [];
      let cursor = "";
      for (let page = 0; page < 3; page++) {
        const res = await app.request(`/api/runs?limit=2${cursor}`, { headers: authHeaders(ctx) });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          data: { id: string }[];
          total: number;
          hasMore: boolean;
        };
        expect(body.total).toBe(5);
        expect(body.hasMore).toBe(page < 2);
        expect(body.data).toHaveLength(page < 2 ? 2 : 1);
        seen.push(...body.data.map((r) => r.id));
        cursor = `&startingAfter=${body.data.at(-1)!.id}`;
      }
      expect(new Set(seen).size).toBe(5);
    });

    it("respects org isolation", async () => {
      const otherCtx = await createTestContext({ orgSlug: "isolatedrunorg" });
      await seedAgent({
        id: "@isolatedrunorg/secret-agent",
        orgId: otherCtx.orgId,
        createdBy: otherCtx.user.id,
      });
      await seedRun({
        packageId: "@isolatedrunorg/secret-agent",
        orgId: otherCtx.orgId,
        spaceId: otherCtx.defaultSpaceId,
        userId: otherCtx.user.id,
        status: "success",
      });

      const res = await app.request("/api/runs", { headers: authHeaders(ctx) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: unknown[]; total: number };
      expect(body.data).toHaveLength(0);
      expect(body.total).toBe(0);
    });

    it("returns 401 without authentication", async () => {
      const res = await app.request("/api/runs");
      expect(res.status).toBe(401);
    });
  });

  // ─── Unauthenticated writes ─────────────────────────────────

  describe("authentication", () => {
    it("PUT /api/runs/read-all and /api/runs/{id}/read return 401 without credentials", async () => {
      expect((await app.request("/api/runs/read-all", { method: "PUT" })).status).toBe(401);
      expect((await app.request("/api/runs/run_x/read", { method: "PUT" })).status).toBe(401);
    });
  });

  // ─── Credential ceiling ─────────────────────────────────────
  //
  // A run's read state is capped by the run read: a delegated credential
  // without a run-read scope neither reads nor marks it.

  describe("credential ceiling", () => {
    async function keyHeaders(scopes: string[]): Promise<Record<string, string>> {
      const key = await seedApiKey({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        createdBy: ctx.user.id,
        scopes,
      });
      return { Authorization: `Bearer ${key.rawKey}` };
    }

    it("read: a key without a run-read scope is refused", async () => {
      await seedFinishedRun({ actor: { userId: ctx.user.id } });
      const headers = await keyHeaders(["agents:run"]);
      const res = await app.request("/api/runs?unread=true", { headers });
      expect(res.status).toBe(403);
    });

    it("read: a key with runs:read lists the caller's unread run", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id } });
      expect(await unreadRunIds(await keyHeaders(["runs:read"]))).toEqual([run.id]);
    });

    it("write: a key without a run-read scope is refused and nothing is marked", async () => {
      const run = await seedFinishedRun({ actor: { userId: ctx.user.id } });
      const headers = await keyHeaders(["agents:run"]);
      expect((await readAll(headers)).status).toBe(403);
      expect(await markRead(headers, run.id)).toBe(403);
      expect(await unreadCount(authHeaders(ctx))).toBe(1);
    });

    it("write: a key with runs:read-all marks the caller's run read", async () => {
      await seedFinishedRun({ actor: { userId: ctx.user.id } });
      expect((await readAll(await keyHeaders(["runs:read-all"]))).status).toBe(200);
      expect(await unreadCount(authHeaders(ctx))).toBe(0);
    });

    it("write: a cookie session, which carries no ceiling, marks it read", async () => {
      await seedFinishedRun({ actor: { userId: ctx.user.id } });
      expect((await readAll(authHeaders(ctx))).status).toBe(200);
      expect(await unreadCount(authHeaders(ctx))).toBe(0);
    });
  });
});
