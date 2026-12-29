// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { NestedRunHostContext } from "@appstrate/ui/transcript/nested-run-host";
import type { TranscriptItem } from "@appstrate/ui/transcript/rows";
import { OpenRunScope } from "@appstrate/ui/transcript/run-work";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import {
  LaunchedRunsContext,
  useLaunchedRunFacts,
  useLaunchedRuns,
  type LaunchingRun,
} from "../../hooks/use-run-in-tree";
import { useNestedRunHost, useTranscriptWords } from "../../hooks/use-run-transcript";

/**
 * Around a run's transcript (its Journal, its message in a conversation): the words it is drawn
 * with, where the runs it names are read (in its own space), what those it launched are at, and the
 * run marked open so a run naming it does not open it again inside itself.
 */
export function RunTranscriptScope({
  run,
  entries,
  items,
  children,
}: {
  run: LaunchingRun;
  entries: readonly PublicTranscriptEntry[];
  /** Those of `entries`. */
  items: readonly TranscriptItem[];
  children: ReactNode;
}) {
  const words = useTranscriptWords("runs");
  const launched = useLaunchedRuns(run, entries, items);
  const host = useNestedRunHost(run.spaceId, useLaunchedRunFacts(launched));
  return (
    <TranscriptTextContext value={words}>
      <NestedRunHostContext value={host}>
        <LaunchedRunsContext value={launched}>
          <OpenRunScope runId={run.id}>{children}</OpenRunScope>
        </LaunchedRunsContext>
      </NestedRunHostContext>
    </TranscriptTextContext>
  );
}
