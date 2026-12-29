// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The files a hosted run publishes, all stored through `storeRunFile`: the `publish_file`
 * uploader (text the model wrote, and with a sandbox's workspace a file read through its port)
 * and, with that workspace, the end-of-run `outputs/` sweep.
 */

import { getEnv } from "@appstrate/env";
import { getErrorMessage } from "@appstrate/core/errors";
import { sanitizeFilename } from "@appstrate/core/naming";
import {
  UploadError,
  createPortFileUploader,
  portOutputsSource,
  summarizeArtifacts,
  sweepOutputs,
  type PublishedIdentities,
  type PublishFileBytes,
  type UploadFailureCode,
  type WorkspacePort,
} from "@appstrate/runner-pi";
import type { FileUploader } from "@appstrate/runner-pi/harness-tools";
import type { RunArtifactsSummary } from "@appstrate/afps-runtime/runner";
import { withoutQuery } from "../../lib/db-helpers.ts";
import { ApiError } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import { assertRunPublishes, storeRunFile, type PublishingRun } from "../run-files-publish.ts";
import type { TranscriptStep } from "../state/transcript.ts";

/** The upload failure a refusal of the store names: over a cap, over the quota, run not live. */
function uploadFailureCode(status: number): UploadFailureCode {
  if (status === 413) return "file_too_large";
  if (status === 403) return "quota_exceeded";
  if (status === 409) return "conflict";
  return "upload_failed";
}

/**
 * Bound on the end-of-run `outputs/` sweep: two minutes. The run's terminal waits for it, and
 * the run's heartbeat goes on meanwhile; past it the sweep's reads and uploads are aborted, the
 * files it published stay published, and the run's artifacts are `partial`.
 */
const OUTPUTS_SWEEP_TIMEOUT_MS = 120_000;

export interface RunFilePublisher {
  /**
   * The `publish_file` tool's uploader, reading a workspace file only when the run has a
   * workspace. It stops reading and storing once the run's signal or the call's own aborts.
   */
  uploader: FileUploader;
  /**
   * Publishes what `outputs/` holds that the run did not publish already, recording each file's
   * `file_published` step through `emit`, within
   * {@link OUTPUTS_SWEEP_TIMEOUT_MS} (`timeoutMs` for a test). A listing of `outputs/` that failed
   * and each file that did are counted in the summary; null only when the run's own signal ended
   * the sweep. Null without a workspace (there is no `outputs/`) and in another run's workspace
   * (its owner's sweep publishes it).
   */
  sweep:
    | ((
        emit: (step: TranscriptStep) => void | Promise<void>,
        timeoutMs?: number,
      ) => Promise<RunArtifactsSummary | null>)
    | null;
}

export function runFilePublisher(
  run: PublishingRun,
  signal: AbortSignal,
  port: WorkspacePort | null,
  /** The record of what the runs sharing the workspace published, `run` being one or its owner. */
  sharing?: { as: "owner" | "sharer"; published: PublishedIdentities },
): RunFilePublisher {
  const maxFileBytes = getEnv().FILE_MAX_BYTES;
  const { keys: publishedKeys, sources: publishedSourceHashes }: PublishedIdentities =
    sharing?.as === "sharer" ? sharing.published : { keys: new Set(), sources: new Map() };
  const publish: PublishFileBytes = async (file, bound) => {
    const name = sanitizeFilename(file.name);
    try {
      const { packageId } = await assertRunPublishes(run.id);
      // A run stopped while the read above was pending stores nothing.
      bound?.throwIfAborted();
      const { file: stored } = await storeRunFile(run, packageId, {
        name,
        // Declared from the name; the store relabels it from the bytes it recognises.
        mime: Bun.file(name).type.split(";")[0]!,
        body: file.body,
      });
      return stored;
    } catch (err) {
      if (err instanceof ApiError) {
        throw new UploadError(
          uploadFailureCode(err.status),
          `upload of '${name}' failed — ${err.message}`,
        );
      }
      // The model reads this message.
      throw withoutQuery(err);
    }
  };
  const within = (call?: AbortSignal) => (call ? AbortSignal.any([signal, call]) : signal);
  const content: FileUploader["content"] = async (text, name, call) => {
    const bytes = new TextEncoder().encode(text);
    const doc = await publish(
      { name, size: bytes.byteLength, body: new Blob([bytes]).stream() },
      within(call),
    );
    // Counted toward the sweep's file cap and its identity of a file already published.
    publishedKeys.add(`${doc.sha256}:${doc.name}`);
    return doc;
  };
  if (!port) return { uploader: { content }, sweep: null };
  const uploader = createPortFileUploader({
    port,
    publish,
    publishedKeys,
    publishedSourceHashes,
    maxFileBytes,
  });
  const path: FileUploader["path"] = (rel, name, call) =>
    uploader(rel, name, undefined, within(call));
  if (sharing?.as === "sharer") {
    return { uploader: { content, path, sharedWorkspace: true }, sweep: null };
  }
  return {
    uploader: { content, path },
    async sweep(emit, timeoutMs = OUTPUTS_SWEEP_TIMEOUT_MS) {
      const bound = AbortSignal.timeout(timeoutMs);
      const swept = AbortSignal.any([signal, bound]);
      const result = await sweepOutputs(portOutputsSource(port, { maxFileBytes, signal: swept }), {
        uploader,
        publishedKeys,
        publishedSourceHashes,
        ...(sharing ? { sharers: sharing.published } : {}),
        maxFileBytes,
        maxFiles: getEnv().RUN_MAX_FILES,
        emit,
        logWarn: (message, data) => logger.warn(message, { runId: run.id, ...data }),
      }).catch((err: unknown) => {
        // The sweep rejects only on an abort of `swept`.
        if (!swept.aborted) throw err;
        logger.warn("outputs sweep aborted", { runId: run.id, error: getErrorMessage(err) });
        // Cut by its bound before `outputs/` was listed: what it holds was never seen.
        return bound.aborted
          ? { published: [], skipped: [], failed: [], truncated: true, refused: 0 }
          : null;
      });
      if (bound.aborted) {
        logger.warn("outputs sweep reached its time bound", { runId: run.id, timeoutMs });
      }
      return result ? summarizeArtifacts(result) : null;
    },
  };
}
