// SPDX-License-Identifier: Apache-2.0

/**
 * Per-run input-file storage.
 *
 * A run's input files (user uploads) are streamed in during upload-consume,
 * each as its own object keyed by its workspace name, so neither the platform
 * nor the sandbox buffers a whole file. The hosted loop places them into the
 * run's sandbox workspace and serves their text to `read_resource`, both
 * through {@link downloadRunFileStream}.
 *
 * Everything for a run is keyed under its runId and deleted through the
 * transactional outbox on teardown. The files manifest is the deletion index,
 * so cleanup needs no storage `list` primitive.
 */

import * as storage from "@appstrate/db/storage";
import { db } from "@appstrate/db/client";
import { getErrorMessage } from "@appstrate/core/errors";
import { logger } from "../lib/logger.ts";
import { assertUniqueWorkspaceNames } from "./run-file-naming.ts";
import { enqueueStorageDeletion, type StorageDeletionJobInput } from "./storage-deletion.ts";
import {
  RUN_WORKSPACE_BUCKET,
  runWorkspaceFileKey,
  runWorkspaceManifestKey,
  type RunFileMeta,
  type RunFilesManifest,
} from "./run-workspace-manifest.ts";

/**
 * The deletion-outbox job that purges every object of a run's workspace: the
 * manifest, which the worker expands into the run's file objects. One bounded
 * row per run, no storage I/O — so ANY caller (run finalize, org/space
 * cascade) can enqueue it inside the very transaction that makes the run's
 * deletion durable.
 */
export function runWorkspaceDeletionJobs(runId: string, reason: string): StorageDeletionJobInput[] {
  return [{ bucket: RUN_WORKSPACE_BUCKET, storageKey: runWorkspaceManifestKey(runId), reason }];
}

/**
 * Stream a single input file into the run's workspace storage. The bytes
 * are piped from the source stream straight to the file object without
 * being buffered in API memory — the platform never holds the whole file.
 *
 * Files are streamed in during upload-consume (before the run launches),
 * so the manifest is written separately once all files have streamed (see {@link writeRunFilesManifest}).
 */
export function streamRunFile(
  runId: string,
  name: string,
  stream: ReadableStream<Uint8Array>,
): Promise<string> {
  return storage.uploadStream(RUN_WORKSPACE_BUCKET, runWorkspaceFileKey(runId, name), stream);
}

/**
 * Write the files manifest, the run's deletion index. Called once, after every
 * file for the run has been streamed in. Asserts the workspace names are unique
 * before persisting: a run's input files are keyed by workspace name in
 * storage and in the sandbox workspace, so a duplicate would silently overwrite
 * one file with another (400 `duplicate_file_name`).
 */
export function writeRunFilesManifest(runId: string, files: RunFileMeta[]): Promise<string> {
  assertUniqueWorkspaceNames(files.map((d) => d.workspace_name));
  const manifest: RunFilesManifest = { files };
  return storage.uploadFile(
    RUN_WORKSPACE_BUCKET,
    runWorkspaceManifestKey(runId),
    new TextEncoder().encode(JSON.stringify(manifest)),
  );
}

/** Stream a single run file. Returns null when absent. */
export function downloadRunFileStream(
  runId: string,
  name: string,
): Promise<ReadableStream<Uint8Array> | null> {
  return storage.downloadStream(RUN_WORKSPACE_BUCKET, runWorkspaceFileKey(runId, name));
}

/**
 * Roll back files streamed in during upload-consume when a run aborts
 * before its row exists (e.g. a size/MIME mismatch or input-validation
 * failure mid-trigger). The manifest is not yet the deletion index at this
 * stage — it may be absent or partial — so the caller passes the doc names it
 * attempted.
 *
 * The run row never committed, so there is no business transaction to join: the
 * deletions go through the transactional outbox in their OWN short transaction
 * (the durable record), and the worker performs the idempotent physical delete.
 * Never throws (best-effort caller contract) — a failed enqueue is logged, not
 * propagated, so it can't mask the failure the caller is already unwinding.
 */
export async function deleteRunFiles(runId: string, names: string[]): Promise<void> {
  const keys = [runWorkspaceManifestKey(runId), ...names.map((n) => runWorkspaceFileKey(runId, n))];
  try {
    await db.transaction((tx) =>
      enqueueStorageDeletion(
        tx,
        keys.map((k) => ({
          bucket: RUN_WORKSPACE_BUCKET,
          storageKey: k,
          reason: "run_input_rollback",
        })),
      ),
    );
  } catch (error) {
    logger.warn("Failed to enqueue run file rollback deletion (best-effort)", {
      runId,
      error: getErrorMessage(error),
    });
  }
}

/**
 * Delete all of a run's workspace storage — files and manifest.
 * Never throws (best-effort caller contract).
 *
 * NO storage read happens here. The manifest key is enqueued unconditionally and
 * the WORKER expands the manifest into the run's file objects (with retry,
 * backoff and dead-letter visibility). Reading the manifest first — to derive
 * the file keys eagerly — made a transient storage failure (S3 503, MinIO
 * timeout) enqueue NOTHING at all: the run is terminal and nothing revisits it.
 * The orphan-reconciliation script DOES scan `run-workspace`
 * (`orphanScanBuckets`, `services/storage-orphans.ts`), but it matches objects
 * by the RUN-ID PREFIX they sit under against the set of live run ids — so
 * anything under a run that still has a row is never reported, and a run torn
 * down without an enqueued job keeps its bytes for exactly as long as its row
 * survives. Enqueue-first is the invariant: a confirmed teardown is always
 * replayable until the objects physically disappear.
 */
export async function deleteRunWorkspace(runId: string): Promise<void> {
  try {
    await db.transaction((tx) =>
      enqueueStorageDeletion(tx, runWorkspaceDeletionJobs(runId, "run_workspace_deleted")),
    );
  } catch (error) {
    logger.warn("Failed to enqueue run workspace deletion (best-effort)", {
      runId,
      error: getErrorMessage(error),
    });
  }
}
