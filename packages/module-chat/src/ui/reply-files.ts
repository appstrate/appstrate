// SPDX-License-Identifier: Apache-2.0

/** The files a reply opens by naming them: the conversation's, as the host's Files tab lists them. */

import { createContext, createElement, useContext, useMemo, type ReactNode } from "react";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useChatHost, type ConversationFile } from "./runtime-context.ts";

export interface ReplyFiles {
  /** The file whose name is the whole of `text`, the most recent of that name; a path names none. */
  named: (text: string) => ConversationFile | undefined;
  byId: (id: string) => ConversationFile | undefined;
}

/** Outer spaces aside, and in NFC: a file named on macOS may be stored in NFD. */
const comparable = (name: string) => name.trim().normalize("NFC");

/** `files` newest first. */
export function replyFilesOf(files: readonly ConversationFile[]): ReplyFiles {
  const byName = new Map<string, ConversationFile>();
  const byId = new Map<string, ConversationFile>();
  for (const file of files) {
    const name = comparable(file.name);
    if (name && !byName.has(name)) byName.set(name, file);
    byId.set(file.id, file);
  }
  return { named: (text) => byName.get(comparable(text)), byId: (id) => byId.get(id) };
}

/** `null` where a reply opens no file: its reader reads none, or the text already is a link's. */
export const ReplyFilesContext = createContext<ReplyFiles | null>(null);

export const useReplyFiles = () => useContext(ReplyFilesContext);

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
  const { useConversationFiles } = useChatHost();
  const files = useConversationFiles(conversationId, active);
  const value = useMemo(() => files && replyFilesOf(files), [files]);
  return createElement(ReplyFilesContext, { value }, children);
}
