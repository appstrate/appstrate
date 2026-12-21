// SPDX-License-Identifier: Apache-2.0

/**
 * Follow a launched run's status in the chat: the run resource, read at mount and each time the
 * host's organization stream opens, that stream's updates until it ends, and the AUTHORITATIVE list of what it produced
 * (`GET /api/files?runId=…&purpose=agent_output`): once it ended, and each time its transcript
 * announces a file while it runs (`refreshFiles`). The transcript itself is read by the shared
 * renderer (`NestedRunBlock`), which follows a running run.
 * It opens no connection of its own: a browser holds few per origin, a thread any number of runs.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { runProducedFilesPath } from "@appstrate/core/start-run-client";
import { canReadRuns } from "@appstrate/core/permissions";
import { useChatTransport } from "./runtime-context.ts";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { readPageWithRetry } from "@appstrate/ui/transcript/use-transcript";
import {
  requestInSpace,
  mergeRunFiles,
  parseRunResource,
  producedFilesFromFileList,
  type ChatRunFile,
  type RunUpdate,
} from "./run-events.ts";
import type { RunStatus } from "@appstrate/core/run-status";

interface RunStatusStream {
  status: RunStatus | undefined;
  packageId: string | undefined;
  /** ISO timestamp the run started executing, once reported. */
  startedAt: string | undefined;
  /** `runs.duration` in ms, once reported: what the run page shows. */
  duration: number | undefined;
  /** The run's own failure message (`runs.error`), once reported. */
  error: string | undefined;
  /**
   * Files this run PRODUCED (`/api/files`), read once it ended and on `refreshFiles`. The caller
   * unions it with the files its launch result lists, never replaces them.
   */
  producedFiles: ChatRunFile[];
  /** The read held more rows than its page (the route clamps `limit` to 100): the line says so. */
  producedFilesTruncated: boolean;
  /** The caller may not read runs, so nothing above will ever be fetched. */
  runDenied: boolean;
  /** Re-reads the produced files into `producedFiles` (a file was published). */
  refreshFiles: () => void;
}

/**
 * What the reader may read of a run, judged where the run ran (the call's space, not the working
 * one): `chat:read` implies neither the run reads nor the produced-file read.
 */
export interface RunReadAccess {
  runs: boolean;
  files: boolean;
}

/** {@link RunReadAccess} from the reader's grants in the run's space. */
export function runReadAccess(has: (permission: string) => boolean): RunReadAccess {
  return { runs: canReadRuns(has), files: has("files:read") };
}

/** How far a run is: a read and a frame may land in either order, and a status only moves on. */
const progress = (status: RunStatus | undefined): number =>
  isTerminalRunStatus(status) ? 2 : status === "running" ? 1 : 0;

/**
 * @param runId       the launched run id (`run_…`), or undefined to stay idle.
 * @param initialStatus status already known from the launch result (e.g.
 *                      `start_run` returns a terminal run) — seeds the line's status
 *                      and follows nothing when already terminal.
 * @param spaceId      the space the run ran in (the space of the conversation's call
 *                      that launched it): its reads name that space, whether or
 *                      not it is the working one.
 * @param access       what the reader may read there ({@link runReadAccess}).
 */
export function useRunStatus(
  runId: string | undefined,
  initialStatus: string | undefined,
  initialPackageId: string | undefined,
  spaceId: string | undefined,
  access: RunReadAccess,
): RunStatusStream {
  const transport = useChatTransport();
  const { runs: readsRuns, files: readsFiles } = access;
  const [status, setStatus] = useState<RunStatus | undefined>(
    isTerminalRunStatus(initialStatus) ? initialStatus : undefined,
  );
  const [packageId, setPackageId] = useState<string | undefined>(undefined);
  const [startedAt, setStartedAt] = useState<string | undefined>(undefined);
  const [duration, setDuration] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [producedFiles, setProducedFiles] = useState<ChatRunFile[]>([]);
  const [producedFilesTruncated, setProducedFilesTruncated] = useState(false);
  const refreshRef = useRef<(() => void) | null>(null);
  const refreshFiles = useCallback(() => refreshRef.current?.(), []);

  // Every field above is derived from ONE run. The effect re-subscribes when
  // `runId` changes but cannot clear them (an effect body may not call
  // `setState` here), so the reset is React's documented render-phase
  // adjustment. It
  // re-renders before anything is painted, so the previous run's values never
  // reach the screen. Without it a line whose `runId` moves between two real
  // ids renders run A's chips, status and timings under run B.
  const [subscribedRunId, setSubscribedRunId] = useState(runId);
  if (subscribedRunId !== runId) {
    setSubscribedRunId(runId);
    setStatus(isTerminalRunStatus(initialStatus) ? initialStatus : undefined);
    setPackageId(undefined);
    setStartedAt(undefined);
    setDuration(undefined);
    setError(undefined);
    setProducedFiles([]);
    setProducedFilesTruncated(false);
  }

  useEffect(() => {
    if (!runId || !readsRuns || !transport) return;
    const reads = new AbortController();
    let cancelled = false;
    let last: RunStatus | undefined = isTerminalRunStatus(initialStatus)
      ? initialStatus
      : undefined;
    let filesRead = false;
    let unfollow: (() => void) | undefined;
    const request = requestInSpace(transport.request, spaceId);

    const readProducedFiles = async (): Promise<void> => {
      if (!readsFiles) return;
      try {
        const res = await request(runProducedFilesPath(runId));
        const page = producedFilesFromFileList(await res.json(), runId);
        if (!page || cancelled) return;
        if (page.files.length > 0) setProducedFiles((prev) => mergeRunFiles(prev, page.files));
        if (page.hasMore) setProducedFilesTruncated(true);
      } catch {
        // ignore — the launch result's files remain
      }
    };
    refreshRef.current = () => void readProducedFiles();

    const apply = (run: RunUpdate): void => {
      if (cancelled || run.id !== runId || progress(run.status) < progress(last)) return;
      last = run.status;
      setStatus(run.status);
      if (run.packageId) setPackageId(run.packageId);
      if (run.startedAt) setStartedAt(run.startedAt);
      if (typeof run.duration === "number") setDuration(run.duration);
      if (run.error) setError(run.error);
      if (!isTerminalRunStatus(run.status)) return;
      unfollow?.();
      if (filesRead) return;
      filesRead = true;
      void readProducedFiles();
    };

    const readRun = async (): Promise<void> => {
      try {
        const res = await readPageWithRetry(
          () => request(`/api/runs/${encodeURIComponent(runId)}`),
          reads.signal,
        );
        const run = parseRunResource(await res.json());
        if (run) apply(run);
      } catch {
        // ignore: the stream's updates remain
      }
    };

    // Followed before it is read, so no update falls between the two.
    if (!isTerminalRunStatus(last)) {
      unfollow = transport.followRuns({ onUpdate: apply, onOpen: () => void readRun() });
    }
    void readRun();

    return () => {
      cancelled = true;
      reads.abort();
      refreshRef.current = null;
      unfollow?.();
    };
    // initialStatus is read once at subscribe time; runId is the real identity.
    // `transport` moves with the host's scoping context (organization, role preview): the run is
    // read again under the new authority.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, transport, readsRuns, readsFiles, spaceId]);

  return {
    status,
    packageId: packageId ?? initialPackageId,
    startedAt,
    duration,
    error,
    producedFiles,
    producedFilesTruncated,
    runDenied: !readsRuns,
    refreshFiles,
  };
}
