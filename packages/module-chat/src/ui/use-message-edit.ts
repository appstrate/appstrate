// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import { useAui, useAuiState, useThreadViewportStore } from "@assistant-ui/react";
import type { PendingTurn } from "./chat-thread.ts";
import { focusThreadComposer } from "./composer-focus.ts";
import { useConversationPath, useDraftKeptWhenGone, type KeptDraft } from "./conversation-path.ts";
import { textOfMessage } from "./message-queue.ts";
import { useLatest } from "./use-latest.ts";
import { PlaceContext } from "./version-place.ts";

type Aui = ReturnType<typeof useAui>;

/** Opens the message for editing on its own files, or on `refused`'s text and files: what the server refused. */
function openEdit(aui: Aui, refused?: PendingTurn) {
  const composer = aui.composer();
  if (composer.getState().isEditing) return;
  const sent = refused?.append;
  const files = (sent ?? aui.message().getState()).attachments ?? [];
  composer.beginEdit();
  // assistant-ui also lifts the agent the message launches as a file: it is in the text
  // (`directive-send.ts`). The files are put in again, as `getState()` does not list them yet.
  void composer.clearAttachments();
  for (const file of files) void composer.addAttachment(file);
  if (sent) composer.setText(textOfMessage(sent));
}

export function useMessageEdit(refused: PendingTurn | undefined) {
  const aui = useAui();
  const editing = useAuiState((s) => s.composer.isEditing);
  const refusedEdit = refused?.again ? undefined : refused;
  React.useEffect(() => {
    if (refusedEdit) openEdit(aui, refusedEdit);
  }, [aui, refusedEdit]);
  return { editing, refusedEdit, open: () => openEdit(aui) };
}

/**
 * The place `root` where a message, or an answer, is being changed: shown from its head, left by
 * Escape, by `cancel` or by `leave` as it is sent. `draft` goes to the composer when it is the thread
 * that leaves the message.
 */
export function useEditPlace<E extends HTMLElement>(
  draft: KeptDraft | null,
  refused: PendingTurn | undefined,
  onClosed: () => void,
) {
  const aui = useAui();
  const { dismiss } = useConversationPath();
  const root = React.useRef<E>(null);
  const left = React.useRef(false);
  const getDraft = useLatest(draft);
  useDraftKeptWhenGone(React.useCallback(() => (left.current ? null : getDraft()), [getDraft]));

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
      left.current = true;
      focusThreadComposer(root.current);
    },
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      cancel();
    },
  };
}
