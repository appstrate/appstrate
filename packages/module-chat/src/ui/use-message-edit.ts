// SPDX-License-Identifier: Apache-2.0

import { useEffect } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import type { PendingTurn } from "./chat-thread.ts";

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
  if (!sent) return;
  composer.setText(sent.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n\n"));
}

export function useMessageEdit(refused: PendingTurn | undefined) {
  const aui = useAui();
  const editing = useAuiState((s) => s.composer.isEditing);
  const refusedEdit = refused?.append ? refused : undefined;
  useEffect(() => {
    if (refusedEdit) openEdit(aui, refusedEdit);
  }, [aui, refusedEdit]);
  return { editing, refusedEdit, open: () => openEdit(aui) };
}
