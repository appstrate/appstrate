// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { NestedRunHostContext } from "@appstrate/ui/transcript/nested-run-host";
import { OpenRunScope } from "@appstrate/ui/transcript/run-work";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { useLaunchedRunFacts, type LaunchingRun } from "../../hooks/use-run-in-tree";
import { useNestedRunHost, useTranscriptWords } from "../../hooks/use-run-transcript";

/**
 * Around a run's transcript (its Journal, its message in a conversation): the words it is drawn
 * with, where the runs it names are read (in its own space), what those it launched are at, and the
 * run marked open so a run naming it does not open it again inside itself.
 */
export function RunTranscriptScope({
  run,
  entries,
  children,
}: {
  run: LaunchingRun;
  entries: readonly PublicTranscriptEntry[];
  children: ReactNode;
}) {
  const words = useTranscriptWords("runs");
  const host = useNestedRunHost(run.spaceId, useLaunchedRunFacts(run, entries));
  return (
    <TranscriptTextContext value={words}>
      <NestedRunHostContext value={host}>
        <OpenRunScope runId={run.id}>{children}</OpenRunScope>
      </NestedRunHostContext>
    </TranscriptTextContext>
  );
}
