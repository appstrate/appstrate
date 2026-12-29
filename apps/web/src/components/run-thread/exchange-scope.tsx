// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState, type ReactNode } from "react";
import {
  createTranscriptHolder,
  TranscriptHolderContext,
} from "@appstrate/ui/transcript/use-transcript";
import { abandonUploads, createThreadDrafts, ThreadDraftsContext } from "./thread-drafts";

/**
 * One exchange: moving along it changes the run shown, and keeps the page, the transcripts it read
 * and what is being written in it.
 */
export function ExchangeScope({ children }: { children: ReactNode }) {
  const [transcripts] = useState(createTranscriptHolder);
  const [drafts] = useState(createThreadDrafts);
  useEffect(() => () => abandonUploads(drafts), [drafts]);
  return (
    <TranscriptHolderContext value={transcripts}>
      <ThreadDraftsContext value={drafts}>{children}</ThreadDraftsContext>
    </TranscriptHolderContext>
  );
}
