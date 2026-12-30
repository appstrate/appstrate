// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the transactional storage-deletion outbox (tier0, FS
 * storage):
 *
 *  - `deleteFile` deletes the row AND enqueues a pending deletion job in the
 *    SAME transaction; a failing worker delete leaves the job pending; a later
 *    pass completes it.
 *  - worker pass: success → completedAt; failure → attempts+1, backoff, lastError.
 *  - dead letter: a job past the threshold appears in the dead list; retry resets it.
 *  - `deleteOrganization` enqueues files + uploads keys before the FK cascade.
 *  - `deleteEndUser` enqueues the end-user's staged upload key before the cascade.
 *  - `cleanupExpiredFiles` enqueues instead of best-effort deleting.
 *  - concurrent worker passes don't double-claim (SKIP LOCKED).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq, inArray, isNull } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  spaces,
  files,
  uploads,
  runs,
  organizations,
  storageDeletionJobs,
  chatSessions,
} from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  createFileFromStream,
  deleteFile,
  cleanupExpiredFiles,
} from "../../../src/services/files.ts";
import { deleteOrganization } from "../../../src/services/organizations.ts";
import { createEndUser, deleteEndUser } from "../../../src/services/end-users.ts";
import { createSpace, deleteSpace } from "../../../src/services/spaces.ts";
import { createUpload } from "../../../src/services/uploads.ts";
import {
  enqueueStorageDeletion,
  processStorageDeletionJobs,
  listStorageDeletionJobs,
  retryStorageDeletionJob,
  STORAGE_DELETION_DEAD_LETTER_THRESHOLD,
} from "../../../src/services/storage-deletion.ts";

const app = getTestApp();

type Scope = { orgId: string; spaceId: string };

/** Seed a minimal run row (terminal by default so org delete isn't blocked). */
async function seedRunRow(
  scope: Scope,
  status: "running" | "success" = "success",
  endUserId: string | null = null,
): Promise<string> {
  const id = `run_${crypto.randomUUID()}`;
  await db.insert(runs).values({
    id,
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    endUserId,
    status,
    startedAt: new Date(),
  });
  return id;
}

/** Publish an `agent_output` file from a run's streaming channel; returns the row. */
async function publishDoc(
  scope: Scope,
  runId: string,
  name: string,
  content: string,
  actor: { userId: string | null; endUserId: string | null } = {
    userId: null,
    endUserId: null,
  },
) {
  const { row } = await createFileFromStream(scope, runId, actor, null, {
    name,
    mime: "text/plain",
    body: new Blob([new TextEncoder().encode(content)]).stream(),
  });
  return row;
}

/** Split a stored `bucket/path` key into `{ bucket, inKey }`. */
function split(storageKey: string): { bucket: string; inKey: string } {
  const [bucket, ...rest] = storageKey.split("/");
  return { bucket: bucket!, inKey: rest.join("/") };
}

describe("storage-deletion outbox", () => {
  let ctx: TestContext;
  let scope: Scope;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "sdjorg" });
    scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    void app;
  });

  it("deleteFile removes the row and enqueues a pending job in the same tx; worker completes it", async () => {
    const runId = await seedRunRow(scope);
    const doc = await publishDoc(scope, runId, "d.txt", "some bytes");
    const { bucket, inKey } = split(doc.storageKey);

    await deleteFile(scope, doc.id);

    // Row gone.
    expect(await db.select().from(files).where(eq(files.id, doc.id))).toHaveLength(0);

    // Exactly one pending job for the object.
    const jobs = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, inKey));
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!;
    expect(job.bucket).toBe(bucket);
    expect(job.reason).toBe("file_deleted");
    expect(job.completedAt).toBeNull();
    expect(job.attempts).toBe(0);

    // A failing worker delete leaves the job pending with attempts+1 + backoff.
    let failCalls = 0;
    const failed = await processStorageDeletionJobs({
      deleteFile: async () => {
        failCalls += 1;
        throw new Error("storage boom");
      },
      rand: () => 0,
    });
    expect(failCalls).toBe(1);
    expect(failed.failed).toBe(1);
    const [afterFail] = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.id, job.id));
    expect(afterFail!.completedAt).toBeNull();
    expect(afterFail!.attempts).toBe(1);
    expect(afterFail!.lastError).toContain("storage boom");
    expect(afterFail!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

    // Reset the backoff (operator retry), then a succeeding pass completes it.
    expect(await retryStorageDeletionJob(job.id)).toBe(true);
    const okKeys: string[] = [];
    const ok = await processStorageDeletionJobs({
      deleteFile: async (b, k) => void okKeys.push(`${b}/${k}`),
    });
    expect(ok.completed).toBe(1);
    expect(okKeys).toEqual([`${bucket}/${inKey}`]);
    const [done] = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.id, job.id));
    expect(done!.completedAt).not.toBeNull();
    expect(done!.lastError).toBeNull();
  });

  it("enqueues more jobs than one statement has parameters for", async () => {
    // Four parameters a job, and PostgreSQL's protocol counts those of a statement on 16 bits.
    const jobs = Array.from({ length: 65_536 / 4 }, (_, n) => ({
      bucket: "files",
      storageKey: `${n}.txt`,
      reason: "file_deleted",
    }));
    await enqueueStorageDeletion(db, jobs);
    expect(await db.$count(storageDeletionJobs)).toBe(jobs.length);
  });

  it("worker: told to stop, ends after the delete in progress and leaves the rest pending", async () => {
    await db.transaction((tx) =>
      enqueueStorageDeletion(
        tx,
        ["a.txt", "b.txt"].map((storageKey) => ({
          bucket: "files",
          storageKey,
          reason: "file_deleted",
        })),
      ),
    );
    const stop = new AbortController();
    const res = await processStorageDeletionJobs({
      deleteFile: async () => stop.abort(),
      stop: stop.signal,
    });
    expect(res).toEqual({ claimed: 2, completed: 1, reclaimed: 0, failed: 0 });
    const left = await db
      .select()
      .from(storageDeletionJobs)
      .where(isNull(storageDeletionJobs.completedAt));
    expect(left).toHaveLength(1);
    expect(left[0]!.lastError).toBeNull();
  });

  it("worker: mixed batch — success completes, failure increments attempts + backoff + lastError", async () => {
    await db.transaction((tx) =>
      enqueueStorageDeletion(tx, [
        { bucket: "files", storageKey: "ok/a.txt", reason: "file_deleted" },
        { bucket: "files", storageKey: "fail/b.txt", reason: "file_deleted" },
      ]),
    );

    const res = await processStorageDeletionJobs({
      deleteFile: async (_b, key) => {
        if (key === "fail/b.txt") throw new Error("nope");
      },
      rand: () => 0,
    });
    expect(res.claimed).toBe(2);
    expect(res.completed).toBe(1);
    expect(res.failed).toBe(1);

    const [ok] = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, "ok/a.txt"));
    expect(ok!.completedAt).not.toBeNull();
    // `attempts` counts CLAIMS (incremented by the claim itself), so a job that
    // succeeded on its first claim sits at 1 — that is what makes a job whose
    // execution kills the process still climb toward the dead-letter threshold.
    expect(ok!.attempts).toBe(1);

    const [bad] = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, "fail/b.txt"));
    expect(bad!.completedAt).toBeNull();
    expect(bad!.attempts).toBe(1);
    expect(bad!.lastError).toContain("nope");
    // First failure backs off ≈30s (base) — comfortably in the future.
    expect(bad!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 20_000);
  });

  it("dead letter: a job past the threshold shows in the dead list; retry resets nextAttemptAt", async () => {
    await db.transaction((tx) =>
      enqueueStorageDeletion(tx, {
        bucket: "files",
        storageKey: "dead/x",
        reason: "file_deleted",
      }),
    );
    const [j] = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, "dead/x"));
    // Force it past the dead-letter threshold, parked far in the future.
    await db
      .update(storageDeletionJobs)
      .set({
        attempts: STORAGE_DELETION_DEAD_LETTER_THRESHOLD,
        nextAttemptAt: new Date(Date.now() + 9_999_999),
      })
      .where(eq(storageDeletionJobs.id, j!.id));

    const dead = await listStorageDeletionJobs({ status: "dead", limit: 50 });
    expect(dead.data.some((i) => i.id === j!.id)).toBe(true);
    // Dead is a subset of pending.
    const pending = await listStorageDeletionJobs({ status: "pending", limit: 50 });
    expect(pending.data.some((i) => i.id === j!.id)).toBe(true);
    // Not completed → absent from the completed list.
    const completed = await listStorageDeletionJobs({ status: "completed", limit: 50 });
    expect(completed.data.some((i) => i.id === j!.id)).toBe(false);

    // Retry resets nextAttemptAt to ~now (keeps it retrying — never abandoned).
    expect(await retryStorageDeletionJob(j!.id)).toBe(true);
    const [after] = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.id, j!.id));
    expect(after!.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + 2000);
    expect(after!.completedAt).toBeNull();

    // Retrying a completed / unknown job is a no-op.
    expect(await retryStorageDeletionJob("sdj_does-not-exist")).toBe(false);
  });

  it("paginates every job when several rows share the same createdAt", async () => {
    const createdAt = new Date("2026-07-24T10:00:00.000Z");
    await db.insert(storageDeletionJobs).values(
      ["a", "b", "c"].map((suffix) => ({
        id: `sdj_cursor_${suffix}`,
        bucket: "files",
        storageKey: `cursor/${suffix}`,
        reason: "file_deleted",
        createdAt,
      })),
    );

    const seen: string[] = [];
    let startingAfter: string | undefined;
    for (;;) {
      const page = await listStorageDeletionJobs({
        status: "pending",
        limit: 1,
        ...(startingAfter ? { startingAfter } : {}),
      });
      seen.push(...page.data.map((item) => item.id));
      if (!page.hasMore) break;
      startingAfter = page.data.at(-1)!.id;
    }

    expect(seen).toEqual(["sdj_cursor_c", "sdj_cursor_b", "sdj_cursor_a"]);
    expect(new Set(seen).size).toBe(3);
  });

  it("expands a run manifest and deletes it last so a failed pass stays retryable", async () => {
    const runId = `run_${crypto.randomUUID()}`;
    const manifestKey = `${runId}/manifest.json`;
    const manifest = new TextEncoder().encode(
      JSON.stringify({
        files: [
          { name: "A", workspace_name: "a.txt", size: 1 },
          { name: "B", workspace_name: "b.txt", size: 1 },
        ],
      }),
    );
    await db.transaction((tx) =>
      enqueueStorageDeletion(tx, {
        bucket: "run-workspace",
        storageKey: manifestKey,
        reason: "org_deleted",
      }),
    );

    const deleted: string[] = [];
    let failB = true;
    const deleteFile = async (_bucket: string, key: string): Promise<void> => {
      deleted.push(key);
      if (failB && key.endsWith("/b.txt")) throw new Error("temporary storage failure");
    };
    const downloadFile = async (): Promise<Uint8Array> => manifest;

    const failed = await processStorageDeletionJobs({ deleteFile, downloadFile, rand: () => 0 });
    expect(failed.failed).toBe(1);
    // `files/` is the run-workspace input STORAGE prefix — see
    // `runWorkspaceFileKey`.
    expect(deleted).toEqual([`${runId}/files/a.txt`, `${runId}/files/b.txt`]);
    expect(deleted).not.toContain(manifestKey);

    failB = false;
    const [job] = await db
      .select({ id: storageDeletionJobs.id })
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, manifestKey));
    expect(await retryStorageDeletionJob(job!.id)).toBe(true);
    const retried = await processStorageDeletionJobs({ deleteFile, downloadFile });
    expect(retried.completed).toBe(1);
    expect(deleted.slice(-3)).toEqual([
      `${runId}/files/a.txt`,
      `${runId}/files/b.txt`,
      manifestKey,
    ]);
  });

  it("deleteOrganization enqueues files + uploads keys before the FK cascade", async () => {
    const runId = await seedRunRow(scope, "success");
    const doc = await publishDoc(scope, runId, "org-doc.txt", "org bytes");
    const { bucket: docBucket, inKey: docKey } = split(doc.storageKey);

    const up = await createUpload({
      orgId: scope.orgId,
      spaceId: scope.spaceId,
      createdBy: ctx.user.id,
      name: "u.txt",
      size: 4,
      mime: "text/plain",
    });
    const [upRow] = await db
      .select({ storageKey: uploads.storageKey })
      .from(uploads)
      .where(eq(uploads.id, up.id));
    const { bucket: upBucket, inKey: upKey } = split(upRow!.storageKey);

    await deleteOrganization(scope.orgId);

    // Org (and its cascade) gone.
    expect(
      await db.select().from(organizations).where(eq(organizations.id, scope.orgId)),
    ).toHaveLength(0);

    // A deletion job exists for the file object and the upload object.
    const docJob = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, docKey));
    expect(docJob).toHaveLength(1);
    expect(docJob[0]!.bucket).toBe(docBucket);
    expect(docJob[0]!.reason).toBe("org_deleted");

    const upJob = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, upKey));
    expect(upJob).toHaveLength(1);
    expect(upJob[0]!.bucket).toBe(upBucket);
    expect(upJob[0]!.reason).toBe("org_deleted");

    // The run-workspace manifest key enqueued per run.
    const runJobs = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.bucket, "run-workspace"));
    expect(runJobs.map((r) => r.storageKey)).toEqual([`${runId}/manifest.json`]);
  });

  it("deleteSpace keeps the org quota exact and queues all cascade-owned storage", async () => {
    const spaceRow = await createSpace(scope.orgId, { name: "Disposable" }, ctx.user.id);
    const spaceScope = { orgId: scope.orgId, spaceId: spaceRow.id };
    const runId = await seedRunRow(spaceScope);
    const doc = await publishDoc(spaceScope, runId, "space-doc.txt", "space bytes");
    const { inKey: docKey } = split(doc.storageKey);
    const [before] = await db
      .select({ used: organizations.filesBytesUsed })
      .from(organizations)
      .where(eq(organizations.id, scope.orgId));
    expect(before!.used).toBe(doc.size);

    await deleteSpace(scope.orgId, spaceRow.id);

    expect(await db.select().from(spaces).where(eq(spaces.id, spaceRow.id))).toHaveLength(0);
    const [after] = await db
      .select({ used: organizations.filesBytesUsed })
      .from(organizations)
      .where(eq(organizations.id, scope.orgId));
    expect(after!.used).toBe(0);
    const fileJobs = await db
      .select({ reason: storageDeletionJobs.reason })
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, docKey));
    expect(fileJobs).toHaveLength(1);
    // `reason` is persisted vocabulary, not a label: the operator id-rewrite
    // script matches on it, so the stored string is part of the contract.
    expect(fileJobs[0]!.reason).toBe("space_deleted");

    const workspaceJobs = await db
      .select({ storageKey: storageDeletionJobs.storageKey, reason: storageDeletionJobs.reason })
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.bucket, "run-workspace"));
    expect(workspaceJobs.map((job) => job.storageKey)).toEqual([`${runId}/manifest.json`]);
    expect(new Set(workspaceJobs.map((job) => job.reason))).toEqual(new Set(["space_deleted"]));
  });

  it("deleteSpace detaches a conversation from its origin: its file there leaves, its file elsewhere stays", async () => {
    const origin = await createSpace(scope.orgId, { name: "Origin" }, ctx.user.id);
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: scope.orgId,
      userId: ctx.user.id,
      spaceId: origin.id,
      restricted: true,
    });
    // One file the conversation holds in the default space, one in its origin.
    const elsewhere = await publishDoc(scope, await seedRunRow(scope), "elsewhere.txt", "kept");
    const originScope = { orgId: scope.orgId, spaceId: origin.id };
    const here = await publishDoc(originScope, await seedRunRow(originScope), "here.txt", "gone");
    await db
      .update(files)
      .set({ runId: null, chatSessionId: sessionId })
      .where(inArray(files.id, [elsewhere.id, here.id]));

    await deleteSpace(scope.orgId, origin.id);

    const [session] = await db.select().from(chatSessions).where(eq(chatSessions.id, sessionId));
    expect(session).toMatchObject({ spaceId: null, restricted: false });
    const [kept] = await db.select().from(files).where(eq(files.id, elsewhere.id));
    expect(kept).toMatchObject({ chatSessionId: sessionId, spaceId: scope.spaceId });
    expect(await db.select().from(files).where(eq(files.id, here.id))).toHaveLength(0);
    const jobs = await db
      .select({ reason: storageDeletionJobs.reason })
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, split(here.storageKey).inKey));
    expect(jobs).toEqual([{ reason: "space_deleted" }]);
    const [after] = await db
      .select({ used: organizations.filesBytesUsed })
      .from(organizations)
      .where(eq(organizations.id, scope.orgId));
    expect(after!.used).toBe(kept!.size);
  });

  it("deleteEndUser purges owned bytes but preserves its surviving run workspace", async () => {
    const endUser = await createEndUser(scope, { name: "eu-with-upload" });
    const runId = await seedRunRow(scope, "success", endUser.id);
    const doc = await publishDoc(scope, runId, "eu-doc.txt", "end-user bytes", {
      userId: null,
      endUserId: endUser.id,
    });

    // A staged upload attributed to the end-user (endUserId, no dashboard user).
    const up = await createUpload({
      orgId: scope.orgId,
      spaceId: scope.spaceId,
      createdBy: null,
      endUserId: endUser.id,
      name: "eu.txt",
      size: 4,
      mime: "text/plain",
    });
    const [upRow] = await db
      .select({ storageKey: uploads.storageKey })
      .from(uploads)
      .where(eq(uploads.id, up.id));
    const { bucket: upBucket, inKey: upKey } = split(upRow!.storageKey);

    await deleteEndUser(scope, endUser.id);

    const [survivingRun] = await db
      .select({ endUserId: runs.endUserId })
      .from(runs)
      .where(eq(runs.id, runId));
    expect(survivingRun).toEqual({ endUserId: null });
    const [org] = await db
      .select({ used: organizations.filesBytesUsed })
      .from(organizations)
      .where(eq(organizations.id, scope.orgId));
    expect(org!.used).toBe(0);

    const upJob = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, upKey));
    expect(upJob).toHaveLength(1);
    expect(upJob[0]!.bucket).toBe(upBucket);
    expect(upJob[0]!.reason).toBe("end_user_deleted");
    expect(upJob[0]!.completedAt).toBeNull();
    const { inKey: docKey } = split(doc.storageKey);
    expect(
      await db.select().from(storageDeletionJobs).where(eq(storageDeletionJobs.storageKey, docKey)),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(storageDeletionJobs)
        .where(eq(storageDeletionJobs.bucket, "run-workspace")),
    ).toHaveLength(0);
  });

  it("cleanupExpiredFiles enqueues the purge instead of best-effort deleting", async () => {
    const runId = await seedRunRow(scope);
    const doc = await publishDoc(scope, runId, "old.txt", "expired bytes");
    const { inKey } = split(doc.storageKey);
    // Make it eligible for the expiry sweep.
    await db
      .update(files)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(files.id, doc.id));

    const removed = await cleanupExpiredFiles();
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await db.select().from(files).where(eq(files.id, doc.id))).toHaveLength(0);

    const jobs = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, inKey));
    expect(jobs).toHaveLength(1);
    // The expiry sweep gets its OWN label, distinct from its `file_deleted`
    // sibling, so an operator's `GROUP BY reason` separates a user delete from
    // a retention sweep.
    expect(jobs[0]!.reason).toBe("file_expired");
    expect(jobs[0]!.completedAt).toBeNull();
  });

  it("a second pass does not re-claim already-completed jobs", async () => {
    await db.transaction((tx) =>
      enqueueStorageDeletion(tx, [
        { bucket: "files", storageKey: "seq/1", reason: "file_deleted" },
        { bucket: "files", storageKey: "seq/2", reason: "file_deleted" },
      ]),
    );
    const seen: string[] = [];
    const del = async (_b: string, key: string): Promise<void> => void seen.push(key);

    const first = await processStorageDeletionJobs({ deleteFile: del });
    expect(first.completed).toBe(2);
    const second = await processStorageDeletionJobs({ deleteFile: del });
    // Nothing left to claim — the completed_at IS NULL filter excludes them.
    expect(second.claimed).toBe(0);
    expect(seen.sort()).toEqual(["seq/1", "seq/2"]);
  });

  // The claim is a single UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP
  // LOCKED) that leases the rows (pushes next_attempt_at forward), so two passes
  // can never both claim the same job: real Postgres partitions them via SKIP
  // LOCKED; PGlite serializes the two claims on its single connection and the
  // lease keeps the second from re-picking the first's rows. Safe on both tiers.
  it("concurrent worker passes don't double-claim (SKIP LOCKED lease)", async () => {
    const keys = Array.from({ length: 8 }, (_, i) => `conc/${i}`);
    await db.transaction((tx) =>
      enqueueStorageDeletion(
        tx,
        keys.map((k) => ({ bucket: "files", storageKey: k, reason: "file_deleted" })),
      ),
    );
    const seen: string[] = [];
    const del = async (_b: string, key: string): Promise<void> => {
      await new Promise((r) => setTimeout(r, 5));
      seen.push(key);
    };
    const [a, b] = await Promise.all([
      processStorageDeletionJobs({ deleteFile: del }),
      processStorageDeletionJobs({ deleteFile: del }),
    ]);
    expect(a.completed + b.completed).toBe(8);
    // Every key deleted exactly once — no overlap between the two passes.
    expect(seen.length).toBe(8);
    expect(new Set(seen).size).toBe(8);
    // …and no claim ordinal was lost: each job was claimed exactly once, so its
    // counter reads 1. A pass settling a job another pass had re-claimed would
    // show up here as a clobbered counter.
    const rows = await db.select().from(storageDeletionJobs);
    expect(rows.map((r) => r.attempts)).toEqual(Array(8).fill(1));
  });

  // ---------------------------------------------------------------------------
  // Crash safety: the claim, not the settle, is what counts an attempt
  // ---------------------------------------------------------------------------

  it("counts the attempt at CLAIM time, so a job that kills its worker still reaches dead-letter", async () => {
    await db.transaction((tx) =>
      enqueueStorageDeletion(tx, {
        bucket: "files",
        storageKey: "crash/loop",
        reason: "file_deleted",
      }),
    );
    const [job] = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, "crash/loop"));

    // The counter is already advanced WHILE the delete executes: if the process
    // died right here (OOM on a pathological manifest) — never reaching any
    // settle — the row would still carry the attempt.
    let observedDuringExecution = -1;
    await processStorageDeletionJobs({
      deleteFile: async () => {
        const [live] = await db
          .select({ attempts: storageDeletionJobs.attempts })
          .from(storageDeletionJobs)
          .where(eq(storageDeletionJobs.id, job!.id));
        observedDuringExecution = live!.attempts;
        throw new Error("worker died here");
      },
      rand: () => 0,
    });
    expect(observedDuringExecution).toBe(1);

    // Replay the crash loop: each lease expiry hands the job to a new worker
    // that dies the same way. The counter must keep climbing until the job is
    // visible as a dead letter — the old settle-only increment left it pinned at
    // 0 forever, invisible to both the list and the metric.
    for (let i = 0; i < STORAGE_DELETION_DEAD_LETTER_THRESHOLD; i++) {
      // Lease expires (the worker that held it is gone). Backdated rather than
      // stamped "now" so the row is due whatever the API↔DB clock skew.
      await db
        .update(storageDeletionJobs)
        .set({ nextAttemptAt: new Date(Date.now() - 60 * 60 * 1000) })
        .where(eq(storageDeletionJobs.id, job!.id));
      await processStorageDeletionJobs({
        deleteFile: async () => {
          throw new Error("worker died here");
        },
        rand: () => 0,
      });
    }

    const [after] = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.id, job!.id));
    expect(after!.attempts).toBeGreaterThanOrEqual(STORAGE_DELETION_DEAD_LETTER_THRESHOLD);
    expect(after!.completedAt).toBeNull();
    const dead = await listStorageDeletionJobs({ status: "dead", limit: 50 });
    expect(dead.data.some((i) => i.id === job!.id)).toBe(true);
  });
});
