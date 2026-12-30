// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import { useAui, useAuiState, useThreadViewportStore } from "@assistant-ui/react";
import { isWritten } from "@appstrate/ui/composer/drafts";
import type { PendingTurn, UserThreadMessage } from "./chat-thread.ts";
import { focusThreadComposer } from "./focus-composer.ts";
import { useConversationPath, useMessageLeft } from "./conversation-path.ts";
import { draftOf } from "./message-queue.ts";
import { useChatHost } from "./runtime-context.ts";
import { PlaceContext } from "./version-place.ts";

/** The page's draft of the message `turnId` being edited. */
export const editDraftKey = (turnId: string) => `edit:${turnId}`;

/**
 * The editing of a message: opened on what it says, or on what the server refused of its new version.
 * assistant-ui holds that it is edited, the page's draft what is written.
 */
export function useMessageEdit(said: UserThreadMessage | undefined) {
  const aui = useAui();
  const { drafts } = useChatHost();
  const { keepDraft } = useConversationPath();
  const editing = useAuiState((s) => s.composer.isEditing);
  const refusedEdit = said?.refused?.again ? undefined : said?.refused;
  const key = said?.turnId ? editDraftKey(said.turnId) : null;
  const open = ({ parts }: Pick<PendingTurn, "parts">) => {
    // It ends with its editing: one written is being edited.
    if (key === null || isWritten(drafts.get(key))) return;
    drafts.put(key, draftOf(parts));
    const composer = aui.composer();
    if (!composer.getState().isEditing) composer.beginEdit();
  };
  const openRefused = React.useEffectEvent(open);
  React.useEffect(() => {
    if (refusedEdit) openRefused(refusedEdit);
  }, [refusedEdit]);
  useMessageLeft((gone) => {
    if (key === null) return;
    if (gone) keepDraft({ from: key });
    else drafts.end(key);
  });
  return { editing, refusedEdit, open: () => said && open(said) };
}

/**
 * The place `root` where a message, or an answer, is being changed: shown from its head, left by
 * Escape, by `cancel` or by `leave` as it is sent.
 */
export function useEditPlace(refused: PendingTurn | undefined, onClosed: () => void) {
  const aui = useAui();
  const { dismiss } = useConversationPath();
  const root = React.useRef<HTMLDivElement>(null);

  // Taller than the message it replaces: seen from its first line, in a thread at its bottom too.
  const { showHead } = React.useContext(PlaceContext);
  const viewport = useThreadViewportStore();
  const key = React.useId();
  React.useLayoutEffect(() => {
    if (!root.current) return;
    if (viewport.getState().isAtBottom) showHead(root.current, key);
    else void root.current.scrollIntoView({ block: "nearest" });
  }, [viewport, showHead, key]);

  const cancel = () => {
    if (refused) dismiss(refused.localId);
    aui.composer().cancel();
    onClosed();
  };
  return {
    root,
    cancel,
    leave: () => {
      focusThreadComposer(root.current);
      aui.composer().cancel();
    },
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      cancel();
    },
  };
}
