// SPDX-License-Identifier: Apache-2.0

/** The files a reply opens by naming them: the conversation's, as the host's Files tab lists them. */

import { createElement, useMemo, type ReactNode } from "react";
import {
  TranscriptFilesContext,
  transcriptFilesOf,
} from "@appstrate/ui/transcript/transcript-files";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useChatHost } from "./runtime-context.ts";

/** The assistant wrote something: before that, no reply can name a file. */
export function hasReply({ entries, live }: Pick<TranscriptReading, "entries" | "live">): boolean {
  return (
    live.length > 0 ||
    entries.some((entry) => entry.kind === "message" && entry.role === "assistant")
  );
}

/** Reads the conversation's files for the replies under it, once for all of them. */
export function ReplyFilesProvider({
  conversationId,
  active,
  children,
}: {
  conversationId: string;
  active: boolean;
  children: ReactNode;
}) {
  const { useConversationFiles, openFile } = useChatHost();
  const files = useConversationFiles(conversationId, active);
  const value = useMemo(() => files && transcriptFilesOf(files, openFile), [files, openFile]);
  return createElement(TranscriptFilesContext, { value }, children);
}
