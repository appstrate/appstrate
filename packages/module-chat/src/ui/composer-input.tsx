// SPDX-License-Identifier: Apache-2.0

/**
 * The composer's field: assistant-ui's Lexical input, which keeps a skill or agent directive as an
 * atomic inline chip in the text. The library leaves the rest of what the textarea did to its host,
 * which this adds: Enter sends (or queues while a turn runs), the phone's soft-keyboard hint,
 * pasted files as attachments and the phone's no-focus-grab rule (`run-start-focus.ts`).
 */

import { useEffect, useState, type ClipboardEvent } from "react";
import { useAui } from "@assistant-ui/react";
import { cn } from "@appstrate/ui/cn";
import { LexicalComposerInput } from "@assistant-ui/react-lexical";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { mergeRegister } from "@lexical/utils";
import {
  BLUR_COMMAND,
  COMMAND_PRIORITY_HIGH,
  COMMAND_PRIORITY_LOW,
  KEY_ENTER_COMMAND,
} from "lexical";
import { useComposerAttach } from "./composer-attach.ts";
import { isFocusInSidePanel } from "./composer-focus.ts";
import { useChatCommands } from "./use-chat-commands.ts";
import { markdownDirectiveFormatter } from "@appstrate/shared-types/chat/directives";
import { ComposerDirectiveChip } from "./directive-chip.tsx";
import { COMPOSER_INPUT_CLASS } from "./phone-text.ts";
import { shouldBlurAfterRunStart } from "./run-start-focus.ts";
import { useLatest } from "./use-latest.ts";

/**
 * Plain Enter, after the `/` menu had its say: `onEnter` sends or queues. Shift+Enter is a new
 * line, and a keydown that confirms an IME composition (Safari: keyCode 229) is the IME's.
 */
function KeysPlugin({
  onEnter,
  autofocus,
  sparesSidePanel,
}: {
  onEnter: () => void;
  /** `false` on a phone: nothing but the user's tap puts the keyboard up. */
  autofocus: boolean;
  sparesSidePanel: boolean;
}) {
  const [editor] = useLexicalComposerContext();
  const getOnEnter = useLatest(onEnter);
  useEffect(
    () =>
      mergeRegister(
        editor.registerRootListener((root) => root?.setAttribute("enterkeyhint", "send")),
        editor.registerCommand(
          KEY_ENTER_COMMAND,
          (event) => {
            if (!event || event.shiftKey || event.ctrlKey || event.metaKey) return false;
            if (event.isComposing || event.keyCode === 229) return false;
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
      if (sparesSidePanel && isFocusInSidePanel()) return;
      const root = editor.getRootElement();
      if (root && root.ownerDocument.activeElement !== root) editor.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [editor, autofocus, sparesSidePanel]);
  // Rendered after the library's focus plugin, so its run-start listener has run when this one does.
  const aui = useAui();
  useEffect(() => {
    let focusedAtSend = false;
    const focused = () => {
      const root = editor.getRootElement();
      return !!root && root.ownerDocument.activeElement === root;
    };
    const offSend = aui.on("composer.send", () => {
      focusedAtSend = focused();
    });
    // Left since: what starts the next run may be a question's card, which sends without it.
    const offBlur = editor.registerCommand(
      BLUR_COMMAND,
      () => {
        focusedAtSend = false;
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const offStart = aui.on("thread.runStart", () => {
      const atSend = focusedAtSend;
      const held = document.activeElement;
      // The library's focus lands as the editor commits, a microtask its listener has queued.
      queueMicrotask(() => {
        if (shouldBlurAfterRunStart({ autofocus, focusedAtSend: atSend, focusedNow: focused() })) {
          editor.getRootElement()?.blur();
          // Back where it was: a question's card, for a screen reader.
          if (held instanceof HTMLElement) held.focus({ preventScroll: true });
        }
      });
    });
    return () => {
      offSend();
      offBlur();
      offStart();
    };
  }, [aui, editor, autofocus]);
  return null;
}

export function ComposerEditor({
  label,
  placeholder,
  autofocus,
  sparesSidePanel = false,
  cancelOnEscape,
  onEnter,
}: {
  label: string;
  /** What a screen reader hears while the field is empty; the visible one is drawn beside it. */
  placeholder: string;
  autofocus: boolean;
  /** As it mounts, it does not take the focus out of the page's side panel. */
  sparesSidePanel?: boolean;
  /** `false`: Escape is the caller's. By default it stops the turn that runs. */
  cancelOnEscape?: boolean;
  onEnter: () => void;
}) {
  // Read as soon as the field is focused (the `/` menu reads the same cache entry), so the first
  // `/` rarely waits; while it does, the popover itself holds Enter and Tab.
  const [armed, setArmed] = useState(false);
  useChatCommands(armed);
  // Kept from the mount: the library focuses the field each time its `autoFocus` turns true.
  const [spared] = useState(() => sparesSidePanel && isFocusInSidePanel());
  const { add } = useComposerAttach();
  const addPastedFiles = (event: ClipboardEvent) => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!add || files.length === 0) return;
    event.preventDefault();
    add(files);
  };
  return (
    <LexicalComposerInput
      aria-label={label}
      // Sets the field's `aria-placeholder`; the library's own drawing of it is hidden, the
      // composer draws one that fits the width (`ComposerPlaceholder`).
      placeholder={placeholder}
      autoFocus={autofocus && !spared}
      // Enter is the plugin's: it queues while a turn runs and honours the conversation's limit.
      submitMode="none"
      cancelOnEscape={cancelOnEscape}
      formatter={markdownDirectiveFormatter}
      directiveChip={ComposerDirectiveChip}
      onPaste={addPastedFiles}
      onFocus={() => setArmed(true)}
      className={cn(COMPOSER_INPUT_CLASS, "[&_.aui-lexical-placeholder]:hidden")}
    >
      <KeysPlugin onEnter={onEnter} autofocus={autofocus} sparesSidePanel={sparesSidePanel} />
    </LexicalComposerInput>
  );
}
