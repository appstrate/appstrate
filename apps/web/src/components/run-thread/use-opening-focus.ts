// SPDX-License-Identifier: Apache-2.0

import { useContext, useEffect, useEffectEvent, useRef } from "react";
import { useStore } from "zustand";
import { isFocusInSidePanel, shouldAutofocusComposer } from "@appstrate/ui/composer/composer-focus";
import { ThreadConversationContext, useThreadDrafts } from "./thread-drafts";

/**
 * The field of a message box, which takes the focus as a conversation of the chat opens, as the
 * assistant's composer does; what follows takes it from no one. The box under a run this page just
 * launched comes in place of the one that sent, whose focus went with it.
 */
export function useOpeningFocus() {
  const inChat = useContext(ThreadConversationContext) !== null;
  const replaces = useStore(useThreadDrafts(), (held) => held.launched) !== null;
  const area = useRef<HTMLTextAreaElement>(null);
  const onOpen = useEffectEvent(() => {
    if (!inChat || !shouldAutofocusComposer() || isFocusInSidePanel()) return;
    const { activeElement, body } = document;
    if (replaces && activeElement && activeElement !== body) return;
    const field = area.current;
    if (!field) return;
    field.focus({ preventScroll: true });
    // Its text may come from another box: the caret goes after it.
    field.setSelectionRange(field.value.length, field.value.length);
  });
  useEffect(() => onOpen(), []);
  return area;
}
