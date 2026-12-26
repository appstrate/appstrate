// SPDX-License-Identifier: Apache-2.0

/**
 * Follow a launched run in the chat: its row, the files it produced and the runs below it; its
 * transcript is the shared renderer's (`NestedRunBlock`). Nothing here opens a connection: a browser
 * holds few per origin, a thread any number of runs.
 */

import { useCallback, useEffect, useMemo } from "react";
import {
  queryOptions,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
  type UseQueryResult,
} from "@tanstack/react-query";
import { canReadRuns } from "@appstrate/core/permissions";
import { useChatTransport, type ChatTransport } from "./runtime-context.ts";
import type { RunFacts } from "@appstrate/ui/transcript/nested-run-host";
import { isTerminalRunStatus, type RunCall } from "@appstrate/ui/transcript/run-call";
import type { QuestionState } from "./chat-thread.ts";
import { runFactsOf, type ChatRunFile, type RunUpdate } from "./run-events.ts";
import { readRunsBelow, runReadsOf } from "./run-reads.ts";
import type { RunStatus } from "@appstrate/core/run-status";

interface RunStatusStream {
  packageId: string | undefined;
  /**
   * Files this run PRODUCED. The caller unions it with the files its launch result lists, never
   * replaces them.
   */
  producedFiles: ChatRunFile[];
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
function laterRun(held: RunUpdate | null | undefined, next: RunUpdate): RunUpdate {
  if (held && progress(next.status) < progress(held.status)) return held;
  return {
    id: next.id,
    status: next.status,
    error: next.error ?? held?.error,
    packageId: next.packageId ?? held?.packageId,
    agentName: next.agentName ?? held?.agentName,
    duration: next.duration ?? held?.duration,
    // The counts are the row's alone: its `null` says none, where a frame says nothing.
    toolCalls: next.toolCalls === undefined ? held?.toolCalls : next.toolCalls,
    subRuns: next.subRuns === undefined ? held?.subRuns : next.subRuns,
    previousRunId: next.previousRunId === undefined ? held?.previousRunId : next.previousRunId,
    answered: next.answered ?? held?.answered,
    answeredBy: next.answeredBy === undefined ? held?.answeredBy : next.answeredBy,
  };
}

/** Drops a read under way: it may have left too early, and a query's first one would be joined. */
function dropRead(client: QueryClient, queryKey: QueryKey): void {
  void client.cancelQueries({ queryKey, exact: true }, { silent: true, revert: false });
}

/** How long the frames of a run's sub-runs are gathered before its row is read for them. */
const SUB_RUNS_REREAD_MS = 2_000;

const NO_FILES: ChatRunFile[] = [];

function runKeyOf(transport: ChatTransport | null, runId: string | undefined): QueryKey {
  return ["chat", "run", transport?.orgId, runId];
}

const treeKeyOf = (runKey: QueryKey): QueryKey => [...runKey, "tree"];

/** Reads again the row of a run that asked, once one that continues it is read: no frame says it was answered. */
function readAnswered(client: QueryClient, queryKey: QueryKey): void {
  const asked = client.getQueryData<RunUpdate | null>(queryKey);
  if (asked?.status !== "input_required" || asked.answered) return;
  void client.invalidateQueries({ queryKey, exact: true });
}

function runRowQuery(
  client: QueryClient,
  transport: ChatTransport | null,
  runId: string | undefined,
  initialStatus: string | undefined,
) {
  const queryKey = runKeyOf(transport, runId);
  return queryOptions({
    queryKey,
    // `null`: a run the reader does not read, of which nothing is known.
    queryFn: async (): Promise<RunUpdate | null> => {
      const answer = await runReadsOf(transport!).row(runId!);
      const held = client.getQueryData<RunUpdate | null>(queryKey);
      if (answer?.previousRunId) readAnswered(client, runKeyOf(transport, answer.previousRunId));
      return answer ? laterRun(held, answer) : (held ?? null);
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

type RowReads = readonly UseQueryResult<RunUpdate | null>[];
const rowsOf = (reads: RowReads) => reads.flatMap(({ data }) => (data ? [data] : []));

/**
 * How far an agent's question is: what the path says of it, else the `rows` of the run that asked and
 * of those the conversation launched `since`. An answer given on another version of the conversation
 * is none here: the question is still to answer on this one.
 */
function questionPhase(
  { runId, since = [], phase }: QuestionState,
  rows: readonly RunUpdate[],
): QuestionState["phase"] {
  if (phase !== "open") return phase;
  const asked = rows.find(({ id }) => id === runId);
  const answers = ({ id, previousRunId }: RunUpdate) =>
    since.includes(id) && previousRunId === runId;
  if (rows.some(answers) || (asked?.answeredBy && since.includes(asked.answeredBy))) {
    return "answered";
  }
  return !asked || asked.status === "input_required" ? "open" : "closed";
}

const NO_QUESTIONS: readonly QuestionState[] = [];

/**
 * The rows of the runs `calls` launched, by id, as {@link useRunStatus} reads them: no request. One
 * whose question is among `questions` was answered when its card says so.
 */
export function useRunFacts(
  calls: readonly RunCall[],
  questions = NO_QUESTIONS,
): ReadonlyMap<string, RunFacts> {
  const transport = useChatTransport();
  const client = useQueryClient();
  const launched = calls.flatMap(({ runId, status }) => (runId ? [{ runId, status }] : []));
  const since = questions.flatMap((question) => question.since ?? []);
  const others = [...new Set(since)].filter((id) => !launched.some(({ runId }) => runId === id));
  return useQueries({
    queries: [...launched, ...others.map((runId) => ({ runId, status: undefined }))].map(
      ({ runId, status }) => ({
        ...runRowQuery(client, transport, runId, status),
        enabled: false,
      }),
    ),
    combine: useCallback(
      (reads: RowReads) => {
        const rows = rowsOf(reads);
        const facts = new Map(factsById(rows));
        for (const question of questions) {
          const held = facts.get(question.runId);
          const answered = questionPhase(question, rows) === "answered";
          if (held) facts.set(question.runId, { ...held, answered });
        }
        return facts;
      },
      [questions],
    ),
  });
}

/** {@link questionPhase} by the rows {@link useRunStatus} keeps. */
export function useQuestionPhase(
  question: QuestionState | undefined,
): QuestionState["phase"] | undefined {
  const transport = useChatTransport();
  const client = useQueryClient();
  return useQueries({
    queries: (question ? [question.runId, ...(question.since ?? [])] : []).map((runId) => ({
      ...runRowQuery(client, transport, runId, undefined),
      enabled: false,
    })),
    combine: (reads) => question && questionPhase(question, rowsOf(reads)),
  });
}

/** The runs below run `runId`, at every depth, by id: its tree, read with its own row while `open`. */
export function useRunsBelow(
  runId: string,
  open: boolean,
): ReadonlyMap<string, RunFacts> | undefined {
  const transport = useChatTransport();
  const { data } = useQuery({
    queryKey: treeKeyOf(runKeyOf(transport, runId)),
    queryFn: () => readRunsBelow(transport!, runId),
    enabled: open && !!transport,
    staleTime: 0,
  });
  return useMemo(() => data && factsById(data), [data]);
}

/**
 * Keeps the row of a run current while a line shows it (see {@link useRunFacts}), and reads what the
 * run produced once it ended.
 *
 * @param runId       the launched run id (`run_…`), or undefined to stay idle.
 * @param initialStatus status already known from the launch result (e.g.
 *                      `start_run` returns a terminal run) — seeds the run's row
 *                      and follows nothing when already terminal.
 * @param access       what the reader may read where the run ran ({@link runReadAccess}).
 */
export function useRunStatus(
  runId: string | undefined,
  initialStatus: string | undefined,
  initialPackageId: string | undefined,
  access: RunReadAccess,
): RunStatusStream {
  const transport = useChatTransport();
  const client = useQueryClient();
  const readsRun = !!runId && !!transport && access.runs;
  const readsFiles = readsRun && access.files;
  const runKey = useMemo(() => runKeyOf(transport, runId), [transport, runId]);
  const filesKey = useMemo(() => [...runKey, "files"], [runKey]);

  const { data: run } = useQuery({
    ...runRowQuery(client, transport, runId, initialStatus),
    enabled: readsRun,
  });
  const over = isTerminalRunStatus(run?.status);
  // One that asked may still be abandoned.
  const moves = !over || run?.status === "input_required" || (run?.subRuns?.active ?? 0) > 0;

  useEffect(() => {
    if (!readsRun || !moves) return;
    let gathering: ReturnType<typeof setTimeout> | undefined;
    const readAgain = () => {
      clearTimeout(gathering);
      gathering = undefined;
      dropRead(client, runKey);
      dropRead(client, treeKeyOf(runKey));
      void client.invalidateQueries({ queryKey: runKey });
    };
    // What was gathered is read even once this ends: the row may say all is over before the tree does.
    return transport.followRuns({
      onUpdate: (update) => {
        if (update.rootRunId === runId) gathering ??= setTimeout(readAgain, SUB_RUNS_REREAD_MS);
        if (update.id !== runId) return;
        client.setQueryData<RunUpdate | null>(runKey, (held) => laterRun(held, update));
        // The frame does not carry the row's counts.
        if (isTerminalRunStatus(update.status)) readAgain();
      },
      onOpen: readAgain,
    });
  }, [transport, client, readsRun, moves, runId, runKey]);

  const { data: produced, refetch: refetchFiles } = useQuery({
    queryKey: filesKey,
    queryFn: () => runReadsOf(transport!).files(runId!),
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
    packageId: run?.packageId ?? initialPackageId,
    producedFiles: produced ?? NO_FILES,
    runDenied: !access.runs,
    refreshFiles,
  };
}
