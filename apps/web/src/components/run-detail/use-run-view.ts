// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import { handsOverCalls } from "@appstrate/ui/transcript/run-call";
import { transcriptCounts, transcriptItems } from "@appstrate/ui/transcript/rows";
import type { components } from "../../api/client";
import { useRunMemories, useRunPinned } from "../../hooks/use-persistence";
import { useRunRealtime, type RunMetricEvent } from "../../hooks/use-realtime";
import { useRunInTree } from "../../hooks/use-run-in-tree";
import { useRunTranscriptIn } from "../../hooks/use-run-transcript";
import { useCurrentOrgId, useCurrentSpaceId } from "../../hooks/use-scope";
import { runKeys } from "../../lib/query-keys";
import { findRunErrorReason } from "../../lib/run-error";
import { findModelFallback } from "../../lib/run-model-fallback";
import {
  runLaunches,
  runTurnRows,
  transcriptOutput,
  transcriptOutputCall,
} from "../../lib/run-transcript-facts";

/**
 * All that the tabs of a run ({@link RunTab}) draw, read in the run's own space, and kept current
 * while it goes. `memories`: they show, so its memory is read.
 */
export function useRunView(run: EnrichedRun, { memories }: { memories: boolean }) {
  const { id: runId, packageId } = run;
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const qc = useQueryClient();
  // `useGlobalRunSync` (mounted in the Work shell) patches `run.status` directly
  // into the React Query cache from the LISTEN/NOTIFY stream, so reading
  // `run.status` is sufficient — no local mirror needed.
  const running = (ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status);

  const transcript = useRunTranscriptIn(run);
  const { entries } = transcript;
  const handsOver = handsOverCalls(run);
  const facts = useMemo(() => {
    const items = transcriptItems(entries, [], { running, handsOver });
    return {
      output: transcriptOutput(entries),
      outputCall: transcriptOutputCall(items),
      turnRows: runTurnRows(entries),
      counts: transcriptCounts(items),
      handedOver: items.some(
        (item) => item.kind === "tool" && item.client && item.state === "handed_over",
      ),
      externalResults: items.flatMap((item) =>
        item.kind === "client_result" && !item.answer ? [item] : [],
      ),
      launches: runLaunches(entries),
      modelFallback: findModelFallback(entries),
      errorReason: findRunErrorReason(entries),
    };
  }, [entries, running, handsOver]);

  // An unreadable transcript cannot say what the run launched.
  const launched = transcript.status === "error" ? null : facts.launches;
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

  // Per-run SSE for live metric updates. Status patches
  // come from `useGlobalRunSync` (mounted in the Work shell), which writes
  // directly into the same `["run", orgId, spaceId, runId]`
  // cache key and re-reads what the end of a run settles. A message's
  // frames reach this stream alone, which then does both.
  useRunRealtime(running ? runId : null, {
    onMetric: useCallback(
      (metric: RunMetricEvent) => {
        // Patch the cached run row with the running token usage + cost
        // so the overview's Usage card (`run-snapshot-inspector.tsx`)
        // reflects live progress without polling.
        // `runs.cost` is the cached aggregate written at finalize on
        // the server; mid-run we render the broadcaster's
        // `cost_so_far` instead. The next terminal-status invalidation
        // refetches the canonical row so this in-cache shadow is
        // bounded by the run's lifetime.
        //
        // The provenance is patched WITH the number, never separately: a
        // live `cost` paired with the stale (or absent) status of the
        // previous read is how a run nothing could price ends up showing a
        // confident $0.0000 for its whole duration.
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
    running,
    launched,
    output,
    memoryLoading: written.isLoading || pinned.isLoading,
    memoryCount: (written.data?.length ?? 0) + (pinned.data?.length ?? 0),
  };
}

export type RunView = ReturnType<typeof useRunView>;
