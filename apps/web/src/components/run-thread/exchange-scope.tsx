// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState, type ReactNode } from "react";
import type { NewMessage } from "@appstrate/module-chat/ui";
import {
  createTranscriptHolder,
  TranscriptHolderContext,
} from "@appstrate/ui/transcript/use-transcript";
import { useReadShownRun } from "../../hooks/use-run-reads";
import { useRefreshOnPublishedFiles, useRunTranscriptIn } from "../../hooks/use-run-transcript";
import { useRun } from "../../hooks/use-runs";
import { abandonUploads, createThreadDrafts, ThreadDraftsContext } from "./thread-drafts";

/**
 * One exchange: moving along it changes the run shown, and keeps the page, the transcripts it read
 * and what is being written in it.
 */
export function ExchangeScope({
  draft,
  children,
}: {
  /** What its first message begins with. */
  draft?: NewMessage | null;
  children: ReactNode;
}) {
  const [transcripts] = useState(createTranscriptHolder);
  const [drafts] = useState(() => createThreadDrafts(draft));
  useEffect(() => () => abandonUploads(drafts), [drafts]);
  return (
    <TranscriptHolderContext value={transcripts}>
      <ThreadDraftsContext value={drafts}>{children}</ThreadDraftsContext>
    </TranscriptHolderContext>
  );
}

/**
 * What showing a run of the exchange does: it is read, and what it publishes when it is the one
 * `live`. Keyed by it: what one published says nothing of the next.
 */
export function ShownRun({
  runId,
  live,
  unreadAbove,
}: {
  runId: string;
  live: boolean;
  /** Reading it reads others, above it. */
  unreadAbove: boolean;
}) {
  const { data, isPlaceholderData } = useRun(runId);
  // A list's row may stand in for the run.
  const run = isPlaceholderData ? undefined : data;
  useReadShownRun(run, unreadAbove);
  useRefreshOnPublishedFiles(useRunTranscriptIn(live ? run : undefined), runId, run?.spaceId);
  return null;
}
