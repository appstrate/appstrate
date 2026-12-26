// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import { NestedRunHostContext, OpenRunsContext } from "./nested-run-host.ts";
import { usePublishedFiles } from "./published-files.ts";
import { handsOverCalls, isTerminalRunStatus } from "./run-call.ts";
import { useRunTranscript } from "./run-transcript.ts";
import { nestedRunItems, transcriptBlocks } from "./transcript-rows.ts";

async function noPage() {
  return null;
}

/**
 * Reads what run `runId` did, in `spaceId`, from where its host reads runs (`nested-run-host.ts`):
 * neither its system instructions nor its user-role messages, which are its page's. It also keeps
 * what is unfolded of it, since `RunWork`, which draws the result, may be unmounted meanwhile.
 */
export function useRunWork({
  runId,
  spaceId,
  read,
  status,
  error,
  goes,
  onFilesPublished,
}: {
  runId: string | null;
  spaceId: string | null;
  /** Nothing is read until it is `true`. */
  read: boolean;
  /** What is known of the run's status; `undefined` when nothing is. */
  status: string | undefined;
  /** What it ended on, as far as it is known. */
  error?: string | null | undefined;
  /** Something says the run goes; its own transcript's end stops it, whatever that says. */
  goes: boolean;
  /** Called each time its transcript, once read, announces a file not seen yet. */
  onFilesPublished?: (() => void) | undefined;
}) {
  const host = React.useContext(NestedRunHostContext);
  const ancestors = React.useContext(OpenRunsContext);
  const alreadyOpen = runId !== null && ancestors.includes(runId);
  const [open, setOpen] = React.useState<Record<string, boolean>>({});
  const over = isTerminalRunStatus(status);
  const handsOver = handsOverCalls({ status, error });
  const reading = useRunTranscript(read && !alreadyOpen && host && spaceId ? runId : null, {
    orgId: host?.orgId ?? "",
    spaceId: spaceId ?? "",
    viewAs: host?.viewAs ?? null,
    readPage: host?.readPage ?? noPage,
    onStreamRejected: host?.onStreamRejected,
    over,
  });
  const ended = over || reading.complete;
  const inFlight = goes && !ended;
  usePublishedFiles(reading, onFilesPublished, { firstReadIsNews: true });
  const items = React.useMemo(
    () => nestedRunItems(reading.entries, reading.live, { running: inFlight, handsOver }),
    [reading.entries, reading.live, inFlight, handsOver],
  );
  const blocks = React.useMemo(() => transcriptBlocks(items, { fold: true }), [items]);
  return { runId, spaceId, alreadyOpen, reading, items, blocks, ended, inFlight, open, setOpen };
}
