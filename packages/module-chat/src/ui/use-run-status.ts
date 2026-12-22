// SPDX-License-Identifier: Apache-2.0

/**
 * Follow a launched run's status in the chat: the run resource, read at mount and each time the
 * host's organization stream opens, that stream's updates until it ends, and the AUTHORITATIVE
 * list of what it produced, read once it ended and each time its transcript announces a file
 * while it runs (`refreshFiles`). The transcript itself is the shared renderer's
 * (`NestedRunBlock`). It opens no connection of its own: a browser holds few per origin, a thread
 * any number of runs.
 */

import { useCallback, useEffect, useMemo } from "react";
import { useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { runProducedFilesPath } from "@appstrate/core/start-run-client";
import { canReadRuns } from "@appstrate/core/permissions";
import { useChatTransport } from "./runtime-context.ts";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import {
  requestInSpace,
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
   * Files this run PRODUCED (`/api/files`). The caller unions it with the files its launch result
   * lists, never replaces them.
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

/** How far a run is. */
const progress = (status: RunStatus | undefined): number =>
  isTerminalRunStatus(status) ? 2 : status === "running" ? 1 : 0;

/** `held` moved on to `next`. A read and a frame may land in either order: a status only moves on. */
function laterRun(held: RunUpdate | undefined, next: RunUpdate): RunUpdate {
  if (held && progress(next.status) < progress(held.status)) return held;
  return {
    id: next.id,
    status: next.status,
    packageId: next.packageId ?? held?.packageId,
    startedAt: next.startedAt ?? held?.startedAt,
    duration: next.duration ?? held?.duration,
    error: next.error ?? held?.error,
  };
}

/** Reads a query again now, in place of a read under way: that one may have left too early. */
function readAgain(client: QueryClient, queryKey: QueryKey, refetch: () => unknown): void {
  void client.cancelQueries({ queryKey, exact: true }, { silent: true, revert: false });
  void refetch();
}

const NO_FILES: ChatRunFile[] = [];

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
  const client = useQueryClient();
  const readsRun = !!runId && !!transport && access.runs;
  const readsFiles = readsRun && access.files;
  const orgId = transport?.orgId;
  const readSpaceId = spaceId ?? transport?.spaceId;
  const runKey = useMemo(
    () => ["chat", "run", orgId, readSpaceId, runId],
    [orgId, readSpaceId, runId],
  );
  const filesKey = useMemo(() => [...runKey, "files"], [runKey]);
  const read = async (path: string): Promise<unknown> =>
    (await requestInSpace(transport!.request, spaceId)(path)).json();

  const { data: run, refetch: refetchRun } = useQuery({
    queryKey: runKey,
    queryFn: async () => {
      const answer = parseRunResource(await read(`/api/runs/${encodeURIComponent(runId!)}`));
      return laterRun(client.getQueryData<RunUpdate>(runKey), answer);
    },
    enabled: readsRun,
    initialData:
      runId && isTerminalRunStatus(initialStatus)
        ? { id: runId, status: initialStatus }
        : undefined,
    // Nothing follows the run while no line shows it: what is cached may be behind.
    staleTime: 0,
    // The stream's `onOpen` reads a live run again; one that is over does not move.
    refetchOnReconnect: false,
  });
  const over = isTerminalRunStatus(run?.status);

  useEffect(() => {
    if (!readsRun || over) return;
    return transport.followRuns({
      onUpdate: (update) => {
        if (update.id !== runId) return;
        client.setQueryData<RunUpdate>(runKey, (held) => laterRun(held, update));
      },
      onOpen: () => readAgain(client, runKey, refetchRun),
    });
  }, [transport, client, readsRun, over, runId, runKey, refetchRun]);

  const { data: produced, refetch: refetchFiles } = useQuery({
    queryKey: filesKey,
    queryFn: async () =>
      producedFilesFromFileList(await read(runProducedFilesPath(runId!)), runId!),
    // Read by `refreshFiles`: enabled, the query would join a read that left before the end. A read
    // that failed is made again when the network comes back.
    enabled: ({ state }) => readsFiles && state.status === "error",
    staleTime: 0,
  });
  const refreshFiles = useCallback(() => {
    if (readsFiles) readAgain(client, filesKey, refetchFiles);
  }, [client, readsFiles, filesKey, refetchFiles]);
  // `transport` moves with the reader's authority, whose host drops what the last one read.
  useEffect(() => {
    if (over) refreshFiles();
  }, [transport, over, refreshFiles]);

  return {
    status: over || !isTerminalRunStatus(initialStatus) ? run?.status : initialStatus,
    packageId: run?.packageId ?? initialPackageId,
    startedAt: run?.startedAt ?? undefined,
    duration: run?.duration ?? undefined,
    error: run?.error ?? undefined,
    producedFiles: produced?.files ?? NO_FILES,
    producedFilesTruncated: produced?.hasMore === true,
    runDenied: !access.runs,
    refreshFiles,
  };
}
