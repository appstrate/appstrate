// SPDX-License-Identifier: Apache-2.0

/**
 * Run input-file storage (`services/run-workspace-storage.ts`): files streamed
 * in one object each, the manifest written once as the deletion index, and the
 * teardown that queues the manifest key through the transactional outbox for
 * the worker to expand and delete.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { db } from "@appstrate/db/client";
import { eq } from "drizzle-orm";
import { storageDeletionJobs } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { readRunFilesManifest } from "../../helpers/files.ts";
import {
  streamRunFile,
  writeRunFilesManifest,
  downloadRunFileStream,
  deleteRunWorkspace,
} from "../../../src/services/run-workspace-storage.ts";
import { processStorageDeletionJobs } from "../../../src/services/storage-deletion.ts";

/** Store a run's input files the way upload-consume does: each streamed in, then the manifest written once. */
async function seedWorkspace(
  runId: string,
  upload: { files: { name: string; content: Buffer; workspaceName?: string }[] },
): Promise<void> {
  if (upload.files.length === 0) return;
  for (const doc of upload.files) {
    await streamRunFile(runId, doc.workspaceName ?? doc.name, new Response(doc.content).body!);
  }
  await writeRunFilesManifest(
    runId,
    upload.files.map((d) => ({
      name: d.name,
      workspace_name: d.workspaceName ?? d.name,
      size: d.content.byteLength,
    })),
  );
}

describe("run-workspace storage round-trip", () => {
  // Every case starts from an empty outbox: the last one asserts on the
  // `storage_deletion_jobs` rows its own teardown queued.
  beforeEach(async () => {
    await truncateAll();
  });

  it("stores, reads, and deletes the files + manifest", async () => {
    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await seedWorkspace(runId, {
      files: [
        { name: "report.txt", content: Buffer.from("hello world") },
        { name: "data.csv", content: Buffer.from("a,b,c") },
      ],
    });

    // Manifest enumerates the files with their sizes.
    const manifest = await readRunFilesManifest(runId);
    expect(manifest?.files).toEqual([
      { name: "report.txt", workspace_name: "report.txt", size: 11 },
      { name: "data.csv", workspace_name: "data.csv", size: 5 },
    ]);

    // Each file is readable as its own streamed object.
    const reportStream = await downloadRunFileStream(runId, "report.txt");
    expect(reportStream).not.toBeNull();
    expect(await new Response(reportStream!).text()).toBe("hello world");

    // deleteRunWorkspace enqueues the purge into the transactional deletion
    // outbox (all keys in one tx — no silent orphan); the worker performs the
    // physical deletes. Drain it, then the objects are gone.
    await deleteRunWorkspace(runId);
    await processStorageDeletionJobs();
    expect(await readRunFilesManifest(runId)).toBeNull();
    expect(await downloadRunFileStream(runId, "report.txt")).toBeNull();
  });

  it("writes no manifest when there are no files", async () => {
    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await seedWorkspace(runId, { files: [] });
    expect(await readRunFilesManifest(runId)).toBeNull();
  });

  it("deleteRunWorkspace never throws on a missing object", async () => {
    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await deleteRunWorkspace(runId); // must not throw
    await processStorageDeletionJobs();
    expect(await readRunFilesManifest(runId)).toBeNull();
  });

  it("enqueues the whole teardown even when reading the manifest fails, and the worker finishes it", async () => {
    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await seedWorkspace(runId, {
      files: [
        { name: "a.txt", content: Buffer.from("aaa") },
        { name: "b.txt", content: Buffer.from("bbb") },
      ],
    });

    await deleteRunWorkspace(runId);

    // Teardown does NO storage read: the manifest key is durably queued straight away,
    // so a transient storage failure cannot leave a terminal run's bytes with
    // nothing queued to remove them.
    const queued = await db
      .select({ storageKey: storageDeletionJobs.storageKey })
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.bucket, "run-workspace"));
    expect(queued.map((j) => j.storageKey)).toEqual([`${runId}/manifest.json`]);

    // The manifest expansion lives in the WORKER, where a failed read is a
    // retry — not a silent loss. The files survive this pass untouched.
    const failedPass = await processStorageDeletionJobs({
      downloadFile: async () => {
        throw new Error("storage 503 while reading the manifest");
      },
    });
    expect(failedPass.failed).toBe(1);
    expect(await downloadRunFileStream(runId, "a.txt")).not.toBeNull();
    const [pending] = await db
      .select()
      .from(storageDeletionJobs)
      .where(eq(storageDeletionJobs.storageKey, `${runId}/manifest.json`));
    expect(pending!.completedAt).toBeNull();
    expect(pending!.lastError).toContain("503");

    // Once storage recovers (lease/backoff elapsed), the retry purges everything.
    // Backdated rather than stamped "now" so the row is due whatever the API↔DB
    // clock skew.
    await db
      .update(storageDeletionJobs)
      .set({ nextAttemptAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(storageDeletionJobs.storageKey, `${runId}/manifest.json`));
    await processStorageDeletionJobs();
    expect(await readRunFilesManifest(runId)).toBeNull();
    expect(await downloadRunFileStream(runId, "a.txt")).toBeNull();
    expect(await downloadRunFileStream(runId, "b.txt")).toBeNull();
  });
});
