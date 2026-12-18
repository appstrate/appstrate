// SPDX-License-Identifier: Apache-2.0

/**
 * Follow a launched run's status in the chat: the run resource once, then its status live over
 * the run's SSE stream until it ends, and the AUTHORITATIVE list of what it produced
 * (`GET /api/files?runId=…&purpose=agent_output`): once it ended, and each time its transcript
 * announces a file while it runs (`refreshFiles`). The transcript itself is read by the shared
 * renderer (`NestedRunBlock`), which follows a running run.
 *
 * Auth mirrors `OAuthConnectCard`: relative URLs, `credentials: "include"` (cookie session), and
 * the host's forwarded `X-Org-Id` / `X-Space-Id` for the SSE query params.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { runProducedFilesPath } from "@appstrate/core/run-and-wait-client";
import { canReadRuns } from "@appstrate/core/permissions";
import { followSseStream } from "@appstrate/ui/sse-reconnect";
import { useChatTransport } from "./runtime-context.ts";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import {
  requestInSpace,
  buildRunSseUrl,
  mergeRunFiles,
  orgSpaceFromHeaders,
  parseRunResource,
  parseRunUpdateFrame,
  producedFilesFromFileList,
  shouldOpenLiveTail,
  shouldRaiseSweepDone,
  type ChatRunFile,
  type SweepRead,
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
  /**
   * POSITIVE completion signal: `producedFiles` is the run's complete set, so the auto-present
   * rule may count it (`autoPresentFile`). No evidence, no flag (`shouldRaiseSweepDone`): raised
   * only when the `/api/files` read answered a list envelope (zero files included) for a terminal
   * run, by the terminal `run_update` handler, or by the one-shot run read when no live tail opens.
   * Never inferred from the ABSENCE of a tail: its handshake loses the race against the two GETs
   * fired in the same tick, so a run answering `success` before its stream connects would read as
   * settled on a partial set.
   */
  sweepDone: boolean;
  /** The caller may not read runs, so nothing above will ever be fetched. */
  runDenied: boolean;
  /** Re-reads the produced files into `producedFiles` (a file was published); never `sweepDone`. */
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

/**
 * @param runId       the launched run id (`run_…`), or undefined to stay idle.
 * @param initialStatus status already known from the launch result (e.g.
 *                      `run_and_wait` returns a terminal run) — seeds the line's status
 *                      and skips the SSE tail when already terminal
 *                      (`shouldOpenLiveTail`).
 * @param spaceId      the space the run ran in (the space of the conversation's call
 *                      that launched it): its reads and its stream name that
 *                      space, whether or not it is the working one.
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
  const [sweepDone, setSweepDone] = useState(false);
  const refreshRef = useRef<(() => void) | null>(null);
  const refreshFiles = useCallback(() => refreshRef.current?.(), []);

  // Every field above is derived from ONE run. The effect re-subscribes when
  // `runId` changes but cannot clear them (an effect body may not call
  // `setState` here), so the reset is React's documented render-phase
  // adjustment. It
  // re-renders before anything is painted, so the previous run's values never
  // reach the screen. Without it a line whose `runId` moves between two real
  // ids renders run A's chips under run B and can auto-open A's file against
  // B's terminal status: `sweepDone` has no self-correcting path: nothing resets it
  // but this adjustment.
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
    setSweepDone(false);
  }

  useEffect(() => {
    if (!runId || !readsRuns || !transport) return;
    let cancelled = false;
    const request = requestInSpace(transport.request, spaceId);
    const { orgId, spaceId: workingSpaceId, viewAs } = orgSpaceFromHeaders(transport.getHeaders());

    // Decided up front (not after the fetches) because the one-shot run read
    // below needs to know whether anything else will ever report on this run.
    // NOTE this says the tail is OPENABLE, not that it ever opened — see the
    // `onRefused` fallback for the case where the connection never lands.
    // A terminal `initialStatus` opts out: nothing more will be emitted, and
    // the one-shot read below then owns the completion signal.
    const sseUrl = buildRunSseUrl({
      runId,
      orgId,
      spaceId: spaceId ?? workingSpaceId,
      viewAs,
    });
    const willTail = shouldOpenLiveTail({
      initialStatus,
      hasSseContext: !!sseUrl,
    });

    /**
     * Read the authoritative produced-file set, and report whether the read
     * produced EVIDENCE: `"ok"` only when the response was 2xx AND the payload
     * parsed as the list envelope. An envelope listing ZERO files is `"ok"` —
     * a run that produced nothing is a legitimate, complete answer, and must
     * not be confused with a 500 or an error body.
     *
     * The files themselves are unioned into whatever is already there.
     */
    const readProducedFiles = async (): Promise<SweepRead> => {
      if (!readsFiles) return "failed";
      try {
        const res = await request(runProducedFilesPath(runId));
        const page = producedFilesFromFileList(await res.json(), runId);
        if (!page) return "failed";
        if (cancelled) return "failed";
        if (page.files.length > 0) setProducedFiles((prev) => mergeRunFiles(prev, page.files));
        if (page.hasMore) setProducedFilesTruncated(true);
        return "ok";
      } catch {
        return "failed";
      }
    };
    refreshRef.current = () => void readProducedFiles();

    // 1. One-shot current-status fetch (best-effort). On a mid-run reload the
    //     call holds no live status (a launch result's transient `pending`, or
    //     none for a run named by its launch step), so the line would not say
    //     where the run is until the SSE snapshot lands. Seed the
    //     live lifecycle fields from the run resource so the line is correct
    //     immediately. Every setter is a `prev ?? …` merge, so a live
    //     `run_update` frame that arrives first always wins.
    void (async () => {
      try {
        const res = await request(`/api/runs/${encodeURIComponent(runId)}`);
        if (cancelled) return;
        const run = parseRunResource(await res.json());
        if (!run || cancelled) return;
        setStatus((prev) => prev ?? (run.status as RunStatus));
        if (run.packageId) setPackageId((prev) => prev ?? run.packageId ?? undefined);
        if (run.startedAt) setStartedAt((prev) => prev ?? run.startedAt ?? undefined);
        if (typeof run.duration === "number")
          setDuration((prev) => prev ?? run.duration ?? undefined);
        if (run.error) setError((prev) => prev ?? run.error ?? undefined);
        // No live tail will ever open (missing org/space context, or the
        // line mounted on an already-terminal status):
        // this read is the last word on a terminal run, so it also owns the
        // completion signal. With a tail, the `run_update` snapshot below owns
        // it instead — it lands after a strictly larger read.
        //
        // The authoritative read is the whole of the evidence here.
        if (!willTail && isTerminalRunStatus(run.status)) {
          const producedFileRead = await readProducedFiles();
          if (!cancelled && shouldRaiseSweepDone({ status: run.status, producedFileRead })) {
            setSweepDone(true);
          }
        }
      } catch {
        // ignore — SSE remains the source of truth
      }
    })();

    // 2. Live tail. Skipped when org/space context is unavailable, and when
    //    the line mounted on an already-terminal status (`shouldOpenLiveTail`):
    //    the snapshot frame such a stream would answer with only re-runs the
    //    final sweep the one-shot read already covers.
    if (!sseUrl || !willTail) {
      return () => {
        cancelled = true;
        refreshRef.current = null;
      };
    }

    const tail = new AbortController();

    // `sendInitialRunSnapshot` emits a `run_update` on EVERY connect, and the
    // tail is aborted only after an await, so a reconnect (or a fan-out
    // UPDATE on an already-terminal run) could otherwise read the files twice.
    let swept = false;

    const onRunUpdate = (data: string) => {
      const update = parseRunUpdateFrame(data);
      if (!update || cancelled) return;
      setStatus(update.status as RunStatus);
      if (update.packageId) setPackageId(update.packageId);
      if (update.startedAt) setStartedAt(update.startedAt);
      if (typeof update.duration === "number") setDuration(update.duration);
      if (update.error) setError(update.error);
      if (isTerminalRunStatus(update.status) && !swept) {
        swept = true;
        // The authoritative produced-file read; `sweepDone` is raised only on its evidence
        // (`shouldRaiseSweepDone` owns that rule).
        void (async () => {
          let producedFileRead: SweepRead = "not-attempted";
          try {
            if (!cancelled) producedFileRead = await readProducedFiles();
          } finally {
            tail.abort();
            if (!cancelled && shouldRaiseSweepDone({ status: update.status, producedFileRead })) {
              setSweepDone(true);
            }
          }
        })();
      }
    };

    void followSseStream(sseUrl, tail.signal, {
      onFrame: ({ event, data }) => {
        if (event === "run_update") onRunUpdate(data);
      },
      // The tail was OPENABLE, not necessarily OPEN. A refusal the server would
      // repeat (a 401, a 403, a proxy answering something other than an event
      // stream) ends it for good: no `run_update` will ever arrive, and the
      // one-shot run read declined to own the completion signal precisely
      // because `willTail` was true — so without this the line keeps an empty
      // `producedFiles` FOREVER.
      //
      // Deliberately does NOT raise `sweepDone`: the chips are real evidence,
      // "the set is complete" is not — the run may still be in flight, and a
      // mid-stream count of 1 is not the final count.
      onRefused: () => {
        if (!cancelled) void readProducedFiles();
      },
    });

    return () => {
      cancelled = true;
      refreshRef.current = null;
      tail.abort();
    };
    // initialStatus is read once at subscribe time; runId is the real identity.
    // `transport` is a dependency, not a convenience: the host rebuilds it when
    // its scoping context (organization, space, role preview) changes, and this
    // stream reads its URL once at connect. Without it a preview entered while
    // a run's line is mounted keeps tailing under the previous authority. The host
    // also rebuilds it on a list-filter change, which reconnects the stream.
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
    sweepDone,
    runDenied: !readsRuns,
    refreshFiles,
  };
}
