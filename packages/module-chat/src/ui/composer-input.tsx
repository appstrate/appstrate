// SPDX-License-Identifier: Apache-2.0

/**
 * The composer's field: assistant-ui's Lexical input, which keeps a skill or agent directive as an
 * atomic inline chip in the text. The library leaves the rest of what the textarea did to its host,
 * which this adds: Enter submits, the phone's soft-keyboard hint, a field that waits read-only, and
 * the focus at mount and when the thread takes away what held it.
 */

import { useEffect, useRef, useState } from "react";
import { useAuiState } from "@assistant-ui/react";
import { cn } from "@appstrate/ui/cn";
import { LexicalComposerInput } from "@assistant-ui/react-lexical";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { mergeRegister } from "@lexical/utils";
import { COMMAND_PRIORITY_HIGH, KEY_ENTER_COMMAND } from "lexical";
import { isFocusInSidePanel, shouldAutofocusComposer } from "@appstrate/ui/composer/composer-focus";
import { isSendKey } from "@appstrate/ui/composer/send-key";
import { useConversationPath } from "./conversation-path.ts";
import { useChatCommands } from "./use-chat-commands.ts";
import { markdownDirectiveFormatter } from "@appstrate/shared-types/chat/directives";
import { ComposerDirectiveChip } from "./directive-chip.tsx";
import { KeepPlace } from "./keep-place.tsx";
import { COMPOSER_INPUT_CLASS } from "./phone-text.ts";
import { useLatest } from "./use-latest.ts";

function KeysPlugin({
  onEnter,
  autofocus,
  readOnly,
}: {
  onEnter: () => void;
  /** `false` on a phone: nothing but the user's tap puts the keyboard up. */
  autofocus: boolean;
  readOnly: boolean;
}) {
  const [editor] = useLexicalComposerContext();
  const getOnEnter = useLatest(onEnter);
  useEffect(
    () =>
      mergeRegister(
        editor.registerRootListener((root) => root?.setAttribute("enterkeyhint", "send")),
        // After the `/` menu had its say.
        editor.registerCommand(
          KEY_ENTER_COMMAND,
          (event) => {
            if (!event || !isSendKey(event)) return false;
            event.preventDefault();
            getOnEnter()();
            return true;
          },
          COMMAND_PRIORITY_HIGH,
        ),
      ),
    [editor, getOnEnter],
  );
  // The library focuses the editor as it mounts; one that mounts holding a text (a message being
  // edited) is still writing it then, which drops that focus.
  useEffect(() => {
    if (!autofocus) return;
    const frame = requestAnimationFrame(() => {
      if (isFocusInSidePanel()) return;
      const root = editor.getRootElement();
      if (root && root.ownerDocument.activeElement !== root) editor.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [editor, autofocus]);
  useEffect(() => {
    if (!readOnly) return;
    const root = editor.getRootElement();
    const focused = document.activeElement === root;
    editor.setEditable(false);
    return () => {
      editor.setEditable(true);
      if (focused && document.activeElement === document.body) editor.focus();
    };
  }, [editor, readOnly]);
  return null;
}

/**
 * A run that starts or ends takes away what was pressed (Stop, « Try again »), and a message that
 * leaves the thread the field being written in: the focus comes here.
 */
function RefocusPlugin() {
  const [editor] = useLexicalComposerContext();
  const running = useAuiState((s) => s.thread.isRunning);
  const { draftKept } = useConversationPath();
  const was = useRef({ running, draftKept });
  useEffect(() => {
    if (was.current.running === running && was.current.draftKept === draftKept) return;
    was.current = { running, draftKept };
    if (shouldAutofocusComposer() && document.activeElement === document.body) editor.focus();
  }, [editor, running, draftKept]);
  return null;
}

export function ComposerEditor({
  label,
  placeholder,
  autofocus,
  readOnly,
  inThread = false,
  onEnter,
}: {
  label: string;
  /** What a screen reader hears while the field is empty; the visible one is drawn beside it. */
  placeholder: string;
  autofocus: boolean;
  readOnly: boolean;
  /** The one the thread gives the focus to. */
  inThread?: boolean;
  onEnter: () => void;
}) {
  // Read as soon as the field is focused (the `/` menu reads the same cache entry), so the first
  // `/` rarely waits; while it does, the popover itself holds Enter and Tab.
  const [armed, setArmed] = useState(false);
  useChatCommands(armed);
  // Kept from the mount: the library focuses the field each time its `autoFocus` turns true.
  const [spared] = useState(isFocusInSidePanel);
  return (
    <LexicalComposerInput
      aria-label={label}
      // Sets the field's `aria-placeholder`; the library's own drawing of it is hidden, the
      // composer draws one that fits the width (`ComposerPlaceholder`).
      placeholder={placeholder}
      autoFocus={autofocus && !spared}
      // Enter is the plugin's: the library sends its own composer, not the page's draft.
      submitMode="none"
      formatter={markdownDirectiveFormatter}
      directiveChip={ComposerDirectiveChip}
      onFocus={() => setArmed(true)}
      data-thread-field={inThread ? "" : undefined}
      className={cn(COMPOSER_INPUT_CLASS, "[&_.aui-lexical-placeholder]:hidden")}
    >
      <KeepPlace />
      <KeysPlugin onEnter={onEnter} autofocus={autofocus} readOnly={readOnly} />
      {inThread && <RefocusPlugin />}
    </LexicalComposerInput>
  );
}
