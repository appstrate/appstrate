// SPDX-License-Identifier: Apache-2.0

/**
 * `deletePackageRuns` — the two obligations it shares with its siblings.
 *
 * It is the third run-deleting path (`deleteOrganization` and
 * `deleteSpace` are the others) and was the only one honouring neither:
 *
 *  1. **Admission serialization.** The 409 lived in the route
 *     (`DELETE /api/agents/:scope/:name/runs`) as a non-transactional count. A
 *     launch spends ~1.75s of pipeline work before `createRun` inserts, so a
 *     delete arriving in that window counted 0 running, the INSERT then
 *     committed and containers booted, and the transaction's own SELECT saw
 *     the row and deleted it. The container kept running with live credentials
 *     against a run id that no longer existed: every sink POST 404s, no
 *     terminal status, no `onRunStatusChange`, no notification.
 *     `deleteOrganization` closes exactly this window with
 *     `pg_advisory_xact_lock(orgRunConcurrencyLockKey(orgId))` + an
 *     in-transaction re-count; this path now does the same.
 *  2. **The storage outbox.** `deleteSpace` enqueues
 *     `runWorkspaceDeletionJobs` per run. This path never did, so the
 *     input-file objects of every deleted run were left referenced by
 *     no surviving row — invisible to every sweep, forever.
 *
 * The 409 is asserted here rather than only through the route, because the
 * lock and the count are the guard; the route is just one caller of it.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { statementsOf } from "../../helpers/query-plans.ts";
import { seedPackage, seedRun } from "../../helpers/seed.ts";
import { fileLinks, files, runs, storageDeletionJobs } from "@appstrate/db/schema";
import { deletePackageRuns } from "../../../src/services/state/runs.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import {
  RUN_WORKSPACE_BUCKET,
  runWorkspaceManifestKey,
} from "../../../src/services/run-workspace-manifest.ts";

const PACKAGE_ID = "@delruns/agent";

describe("deletePackageRuns", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "delruns" });
    await seedPackage({ id: PACKAGE_ID, orgId: ctx.orgId });
  });

  function scope() {
    return { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
  }

  async function seed(status: "pending" | "running" | "success" | "failed"): Promise<string> {
    const run = await seedRun({
      packageId: PACKAGE_ID,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status,
    });
    return run.id;
  }

  async function deletionJobsFor(runId: string): Promise<{ storageKey: string; reason: string }[]> {
    return db
      .select({ storageKey: storageDeletionJobs.storageKey, reason: storageDeletionJobs.reason })
      .from(storageDeletionJobs)
      .where(inArray(storageDeletionJobs.storageKey, [runWorkspaceManifestKey(runId)]));
  }

  it("enqueues each deleted run's workspace objects into the deletion outbox", async () => {
    const runA = await seed("success");
    const runB = await seed("failed");

    expect(await deletePackageRuns(scope(), PACKAGE_ID)).toEqual({ deleted: 2, messagesKept: 0 });

    for (const runId of [runA, runB]) {
      const jobs = await deletionJobsFor(runId);
      // One bounded row per run: the manifest the worker expands into the
      // run's input-file objects.
      expect(jobs.map((j) => j.storageKey)).toEqual([runWorkspaceManifestKey(runId)]);
      expect(new Set(jobs.map((j) => j.reason))).toEqual(new Set(["package_runs_deleted"]));
    }
    // Same bucket the sibling cascades enqueue against — a job in the wrong
    // bucket is a no-op the worker completes without deleting anything.
    const [sample] = await db
      .select({ bucket: storageDeletionJobs.bucket })
      .from(storageDeletionJobs)
      .limit(1);
    expect(sample!.bucket).toBe(RUN_WORKSPACE_BUCKET);
  });

  for (const status of ["pending", "running"] as const) {
    it(`refuses (409) while a ${status} run exists, and deletes nothing`, async () => {
      const active = await seed(status);
      const done = await seed("success");

      let code: string | undefined;
      let httpStatus: number | undefined;
      try {
        await deletePackageRuns(scope(), PACKAGE_ID);
        throw new Error("expected deletePackageRuns to throw");
      } catch (err) {
        code = (err as { code?: string }).code;
        httpStatus = (err as { status?: number }).status;
      }
      expect(httpStatus).toBe(409);
      expect(code).toBe("run_in_progress");

      // The transaction rolled back whole: the terminal sibling is untouched
      // too, and no workspace object was queued for deletion.
      const surviving = await db
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.orgId, ctx.orgId));
      expect(surviving.map((r) => r.id).sort()).toEqual([active, done].sort());
      expect(await deletionJobsFor(done)).toHaveLength(0);
    });
  }

  it("is not held up by a message being answered, and keeps it", async () => {
    const chatSessionId = await seedConversation(ctx);
    const message = await seedMessage(ctx, PACKAGE_ID, chatSessionId, { status: "running" });
    await seed("success");
    expect(await deletePackageRuns(scope(), PACKAGE_ID)).toEqual({ deleted: 1, messagesKept: 1 });
    const surviving = await db.select({ id: runs.id }).from(runs).where(eq(runs.orgId, ctx.orgId));
    expect(surviving.map((r) => r.id)).toEqual([message.id]);
  });

  it("deletes more runs than one statement could queue the workspaces of", async () => {
    // Four parameters a job, and PostgreSQL's protocol counts those of a statement on 16 bits.
    const MANY = 65_536 / 4;
    await db.execute(sql`INSERT INTO runs (id, org_id, space_id, package_id, status)
      SELECT 'run_' || n, ${ctx.orgId}::uuid, ${ctx.defaultSpaceId}, ${PACKAGE_ID}, 'success'
      FROM generate_series(1, ${MANY}::int) n`);
    // As autovacuum does: on stale statistics a foreign key's check may read every run of the org.
    await db.execute(sql`ANALYZE runs`);

    expect(await deletePackageRuns(scope(), PACKAGE_ID)).toEqual({
      deleted: MANY,
      messagesKept: 0,
    });
    expect(await db.$count(storageDeletionJobs)).toBe(MANY);
  }, 30_000);

  it("names its runs and files in as many parameters, however many there are", async () => {
    const READER = "@delruns/reader";
    await seedPackage({ id: READER, orgId: ctx.orgId });
    const { orgId, defaultSpaceId: spaceId } = ctx;

    /** The parameters of each statement that deletes `count` runs, half of their files kept. */
    async function parametersFor(count: number) {
      const reader = await seedRun({ packageId: READER, orgId, spaceId, status: "success" });
      for (let n = 0; n < count; n++) {
        const runId = await seed("success");
        const file = (name: string) => ({
          id: `${runId}_${name}`,
          ...{ orgId, spaceId, runId, name, storageKey: `files/${runId}/${name}` },
          ...{ purpose: "agent_output" as const, mime: "text/plain", size: 1, sha256: name },
        });
        const kept = file("kept");
        await db.insert(files).values([file("dropped"), kept]);
        await db.insert(fileLinks).values({ orgId, fileId: kept.id, consumerRunId: reader.id });
      }
      const statements = await statementsOf(() => deletePackageRuns(scope(), PACKAGE_ID), {
        inTransactions: true,
      });
      return statements
        .filter((statement) => !statement.sql.startsWith('insert into "storage_deletion_jobs"'))
        .map((statement) => ({ sql: statement.sql, parameters: statement.params.length }));
    }

    const forOne = await parametersFor(1);
    expect(forOne.length).toBeGreaterThan(0);
    expect(await parametersFor(3)).toEqual(forOne);
    // The four files another run reads are kept.
    expect(await db.$count(files)).toBe(4);
  });

  it("deletes runs of the requested package only", async () => {
    const OTHER = "@delruns/other";
    await seedPackage({ id: OTHER, orgId: ctx.orgId });
    const mine = await seed("success");
    const other = await seedRun({
      packageId: OTHER,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
    });

    // A RUNNING run of another package is none of this delete's business — the
    // active-run guard is scoped to the package being emptied, exactly like the
    // route-level count it replaced.
    expect(await deletePackageRuns(scope(), PACKAGE_ID)).toEqual({ deleted: 1, messagesKept: 0 });

    const surviving = await db.select({ id: runs.id }).from(runs).where(eq(runs.orgId, ctx.orgId));
    expect(surviving.map((r) => r.id)).toEqual([other.id]);
    expect(await deletionJobsFor(mine)).toHaveLength(1);
  });
});
