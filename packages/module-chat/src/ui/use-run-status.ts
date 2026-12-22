// SPDX-License-Identifier: Apache-2.0

/**
 * Follow a launched run in the chat: its row (`GET /api/runs/{id}`), read at mount, each time the
 * host's organization stream opens, once the run ended and when a run below it moved (the frames
 * carry no count); that stream's updates until the run and those below it are over; and the
 * AUTHORITATIVE list of what it produced, read once it ended and each time its transcript
 * announces a file while it runs (`refreshFiles`). An open run's sub-runs are read by one read of
 * its tree ({@link useRunsBelow}). The transcript itself is the shared renderer's
 * (`NestedRunBlock`). It opens no connection of its own: a browser holds few per origin, a thread
 * any number of runs.
 */

import { useCallback, useEffect, useMemo } from "react";
import {
  hashKey,
  queryOptions,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
  type UseQueryResult,
} from "@tanstack/react-query";
import { runProducedFilesPath } from "@appstrate/core/start-run-client";
import { canReadRuns } from "@appstrate/core/permissions";
import { useChatTransport, type ChatTransport } from "./runtime-context.ts";
import type { RunFacts } from "@appstrate/ui/transcript/nested-run-host";
import { isTerminalRunStatus, type RunCall } from "@appstrate/ui/transcript/run-call";
import {
  requestInSpace,
  parseRunPage,
  parseRunResource,
  producedFilesFromFileList,
  runFactsOf,
  type ChatRunFile,
  type RunUpdate,
} from "./run-events.ts";
import type { RunStatus } from "@appstrate/core/run-status";

interface RunStatusStream {
  status: RunStatus | undefined;
  packageId: string | undefined;
  /** Its agent's name as its row holds it, once read. */
  agentName: string | undefined;
  /** ISO timestamp the run started executing, once reported. */
  startedAt: string | undefined;
  /** `runs.duration` in ms, once reported: what the run page shows. */
  duration: number | undefined;
  /** The run's own failure message (`runs.error`), once reported. */
  error: string | undefined;
  /** Its row counts runs below it. */
  hasSubRuns: boolean;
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
    agentName: next.agentName ?? held?.agentName,
    startedAt: next.startedAt ?? held?.startedAt,
    duration: next.duration ?? held?.duration,
    error: next.error ?? held?.error,
    // The counts are the row's alone: its `null` says none, where a frame says nothing.
    toolCalls: next.toolCalls === undefined ? held?.toolCalls : next.toolCalls,
    subRuns: next.subRuns === undefined ? held?.subRuns : next.subRuns,
  };
}

/** Drops a read under way: it may have left too early, and a query's first one would be joined. */
function dropRead(client: QueryClient, queryKey: QueryKey): void {
  void client.cancelQueries({ queryKey, exact: true }, { silent: true, revert: false });
}

/** How long the frames of a run's sub-runs are gathered before its row is read for them. */
const SUB_RUNS_REREAD_MS = 2_000;

/** The reads due, by run: every line showing a run asks for the same one. */
const rereads = new WeakMap<
  QueryClient,
  Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>
>();

/**
 * Reads a run's row again within `delay`, with its tree when one is open, in one read however
 * many ask meanwhile. What no line shows any more is not read.
 */
function rereadRun(client: QueryClient, runKey: QueryKey, delay: number): void {
  const due = rereads.get(client) ?? new Map();
  rereads.set(client, due);
  const run = hashKey(runKey);
  const at = Date.now() + delay;
  const planned = due.get(run);
  if (planned && planned.at <= at) return;
  clearTimeout(planned?.timer);
  const timer = setTimeout(() => {
    due.delete(run);
    dropRead(client, runKey);
    dropRead(client, treeKeyOf(runKey));
    void client.invalidateQueries({ queryKey: runKey });
  }, delay);
  due.set(run, { at, timer });
}

const NO_FILES: ChatRunFile[] = [];

/** Where the chat keeps what it reads of a run: its row, and under it its files and its tree. */
function runKeyOf(
  transport: ChatTransport | null,
  runId: string | undefined,
  spaceId: string | undefined,
): QueryKey {
  return ["chat", "run", transport?.orgId, spaceId ?? transport?.spaceId, runId];
}

const treeKeyOf = (runKey: QueryKey): QueryKey => [...runKey, "tree"];

/** Reads `path` in the space the run ran in. */
async function readJson(
  transport: ChatTransport | null,
  spaceId: string | undefined,
  path: string,
): Promise<unknown> {
  return (await requestInSpace(transport!.request, spaceId)(path)).json();
}

/** A run's row, one cache entry for all that shows the run. */
function runRowQuery(
  client: QueryClient,
  transport: ChatTransport | null,
  {
    runId,
    initialStatus,
    spaceId,
  }: { runId: string | undefined; initialStatus: string | undefined; spaceId: string | undefined },
) {
  const queryKey = runKeyOf(transport, runId, spaceId);
  return queryOptions({
    queryKey,
    queryFn: async () => {
      const path = `/api/runs/${encodeURIComponent(runId!)}`;
      const answer = parseRunResource(await readJson(transport, spaceId, path));
      return laterRun(client.getQueryData<RunUpdate>(queryKey), answer);
    },
    initialData:
      runId && isTerminalRunStatus(initialStatus)
        ? { id: runId, status: initialStatus }
        : undefined,
    // Nothing follows the run while no line shows it: what is cached may be behind.
    staleTime: 0,
    // The stream's `onOpen` reads a live run again; one that is over does not move.
    refetchOnReconnect: false,
  });
}

const factsById = (rows: readonly RunUpdate[]): ReadonlyMap<string, RunFacts> =>
  new Map(rows.map((row) => [row.id, runFactsOf(row)]));

const factsOfReads = (reads: UseQueryResult<RunUpdate>[]) =>
  factsById(reads.flatMap(({ data }) => (data ? [data] : [])));

/**
 * What is known of the runs `calls` launched, by id: off the rows their own lines read and follow
 * ({@link useRunStatus}), with no request of its own.
 */
export function useRunFacts(calls: readonly RunCall[]): ReadonlyMap<string, RunFacts> {
  const transport = useChatTransport();
  const client = useQueryClient();
  return useQueries({
    queries: calls.flatMap(({ runId, status, spaceId }) =>
      runId
        ? [
            {
              ...runRowQuery(client, transport, { runId, initialStatus: status, spaceId }),
              enabled: false,
            },
          ]
        : [],
    ),
    combine: factsOfReads,
  });
}

/** The route's largest page. */
const TREE_PAGE_SIZE = 100;
const TREE_FIELDS = ["id", "status", "agent_name", "duration", "tool_call_count", "sub_runs"].join(
  ",",
);

/**
 * What is known of the runs below run `runId`, at every depth, by id: one read of its tree, all
 * pages, while `open`; read again with the run's own row ({@link useRunStatus}).
 */
export function useRunsBelow(
  runId: string,
  spaceId: string | undefined,
  open: boolean,
): ReadonlyMap<string, RunFacts> | undefined {
  const transport = useChatTransport();
  const { data } = useQuery({
    queryKey: treeKeyOf(runKeyOf(transport, runId, spaceId)),
    queryFn: async () => {
      const rows: RunUpdate[] = [];
      for (;;) {
        const last = rows[rows.length - 1]?.id;
        const query = new URLSearchParams({
          root_run_id: runId,
          limit: String(TREE_PAGE_SIZE),
          fields: TREE_FIELDS,
          ...(last ? { startingAfter: last } : {}),
        });
        const page = parseRunPage(await readJson(transport, spaceId, `/api/runs?${query}`));
        rows.push(...page.data);
        if (!page.hasMore || page.data.length === 0) return rows;
      }
    },
    enabled: open && !!transport,
    staleTime: 0,
  });
  return useMemo(() => data && factsById(data), [data]);
}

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
  const runKey = useMemo(() => runKeyOf(transport, runId, spaceId), [transport, runId, spaceId]);
  const filesKey = useMemo(() => [...runKey, "files"], [runKey]);

  const { data: run } = useQuery({
    ...runRowQuery(client, transport, { runId, initialStatus, spaceId }),
    enabled: readsRun,
  });
  const over = isTerminalRunStatus(run?.status);
  const moves = !over || (run?.subRuns?.active ?? 0) > 0;

  useEffect(() => {
    if (!readsRun || !moves) return;
    return transport.followRuns({
      onUpdate: (update) => {
        if (update.rootRunId === runId) rereadRun(client, runKey, SUB_RUNS_REREAD_MS);
        if (update.id !== runId) return;
        client.setQueryData<RunUpdate>(runKey, (held) => laterRun(held, update));
        if (isTerminalRunStatus(update.status)) rereadRun(client, runKey, 0);
      },
      onOpen: () => rereadRun(client, runKey, 0),
    });
  }, [transport, client, readsRun, moves, runId, runKey]);

  const { data: produced, refetch: refetchFiles } = useQuery({
    queryKey: filesKey,
    queryFn: async () =>
      producedFilesFromFileList(
        await readJson(transport, spaceId, runProducedFilesPath(runId!)),
        runId!,
      ),
    // Read by `refreshFiles`: enabled, the query would join a read that left before the end. A read
    // that failed is made again when the network comes back.
    enabled: ({ state }) => readsFiles && state.status === "error",
    staleTime: 0,
  });
  const refreshFiles = useCallback(() => {
    if (!readsFiles) return;
    dropRead(client, filesKey);
    void refetchFiles();
  }, [client, readsFiles, filesKey, refetchFiles]);
  // `transport` moves with the reader's authority, whose host drops what the last one read.
  useEffect(() => {
    if (over) refreshFiles();
  }, [transport, over, refreshFiles]);

  return {
    status: over || !isTerminalRunStatus(initialStatus) ? run?.status : initialStatus,
    packageId: run?.packageId ?? initialPackageId,
    agentName: run?.agentName ?? undefined,
    startedAt: run?.startedAt ?? undefined,
    duration: run?.duration ?? undefined,
    error: run?.error ?? undefined,
    hasSubRuns: (run?.subRuns?.total ?? 0) > 0,
    producedFiles: produced?.files ?? NO_FILES,
    producedFilesTruncated: produced?.hasMore === true,
    runDenied: !access.runs,
    refreshFiles,
  };
}
