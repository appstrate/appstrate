// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { transcriptCounts } from "@appstrate/ui/transcript/rows";
import type { components } from "../../api/client";
import { useRunMemories, useRunPinned } from "../../hooks/use-persistence";
import { useRunRealtime, type RunMetricEvent } from "../../hooks/use-realtime";
import { useRunInTree } from "../../hooks/use-run-in-tree";
import { useRunItems, useRunTranscriptIn } from "../../hooks/use-run-transcript";
import { useCurrentOrgId, useCurrentSpaceId } from "../../hooks/use-scope";
import { runKeys } from "../../lib/query-keys";
import { findRunErrorReason } from "../../lib/run-error";
import { findModelFallback } from "../../lib/run-model-fallback";
import { isInFlight } from "../../lib/run-timeline";
import {
  runLaunches,
  runTurnRows,
  transcriptOutput,
  transcriptOutputCall,
} from "../../lib/run-transcript-facts";

/** What is being written changes no fact: they are derived once per entry recorded. */
const RECORDED_ONLY: never[] = [];

/**
 * All that the tabs of a run ({@link RunTab}) draw, read in the run's own space, and kept current
 * while it goes. `memories`: they show, so its memory is read.
 */
export function useRunView(run: EnrichedRun, { memories }: { memories: boolean }) {
  const { id: runId, packageId } = run;
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const qc = useQueryClient();
  const running = isInFlight(run);

  const transcript = useRunTranscriptIn(run);
  const { entries } = transcript;
  const items = useRunItems(run, transcript, RECORDED_ONLY);
  const { launches, ...facts } = useMemo(
    () => ({
      output: transcriptOutput(entries),
      outputCall: transcriptOutputCall(items),
      turnRows: runTurnRows(entries),
      /** The Trace's lines, by kind. */
      counts: transcriptCounts(items),
      /** The run ended on the call of an external tool. */
      handedOver: items.some(
        (item) => item.kind === "tool" && item.client && item.state === "handed_over",
      ),
      /** The results of external tools it opens on. */
      externalResults: items.flatMap((item) =>
        item.kind === "client_result" && !item.answer ? [item] : [],
      ),
      launches: runLaunches(entries, items),
      modelFallback: findModelFallback(entries),
      errorReason: findRunErrorReason(entries),
    }),
    [entries, items],
  );

  // An unreadable transcript cannot say what the run launched.
  const launched = transcript.status === "error" ? null : launches;
  const inTree = useRunInTree(run, launched);

  // `EnrichedRun.result` mirrors the jsonb column as `unknown`; the generated
  // OpenAPI schema is the authority on its shape, so narrow to that rather
  // than re-declaring the fields here. `output` is deliberately `unknown` in
  // the spec (agent-declared), so it still needs a local narrowing.
  const execResult = run.result as components["schemas"]["Run"]["result"];
  const output =
    facts.output || (execResult?.output as Record<string, unknown> | undefined) || null;

  // Run-level memory rows: only those touched during this run.
  const memoryOf = packageId ?? undefined;
  const written = useRunMemories(memoryOf, runId, { enabled: memories });
  const pinned = useRunPinned(memoryOf, runId, { enabled: memories });

  // Its status comes from `useGlobalRunSync`, which writes into the same row; a message's frames
  // reach this stream alone, which then does both.
  useRunRealtime(running ? runId : null, {
    onMetric: useCallback(
      (metric: RunMetricEvent) => {
        // `runs.cost` is written as the run ends, which reads the row again: until then it holds
        // the stream's. Its provenance goes with it: a live cost beside the status read before
        // would show a run nothing could price at a confident $0.0000.
        qc.setQueryData<EnrichedRun>(runKeys.detail(orgId, spaceId, runId), (prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            token_usage: metric.tokenUsage ?? prev.token_usage,
            cost: metric.costSoFar,
            cost_pricing_status: metric.costPricingStatus,
          };
        });
      },
      [qc, orgId, spaceId, runId],
    ),
  });

  return {
    ...facts,
    /** The run, told of its sub-runs (`useRunInTree`). */
    run: inTree.run,
    ancestors: inTree.ancestors,
    below: inTree.below,
    transcript,
    /** Its structured output and its counts are not known yet. */
    transcriptLoading: transcript.status === "loading",
    running,
    /** The runs its transcript says it launched; `null` when it could not be read. */
    launched,
    output,
    memoryLoading: written.isLoading || pinned.isLoading,
    /** The memory rows it wrote. */
    memoryCount: (written.data?.length ?? 0) + (pinned.data?.length ?? 0),
  };
}

export type RunView = ReturnType<typeof useRunView>;
