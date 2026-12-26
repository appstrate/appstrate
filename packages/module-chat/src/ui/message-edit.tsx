// SPDX-License-Identifier: Apache-2.0

/**
 * A sent message being edited, in its place: the composer's own field and files over assistant-ui's
 * edit composer. What it sends is another version of the message; a send the server refused opens it
 * again on what was typed, and a message that leaves the thread meanwhile hands its draft to the
 * composer.
 */

import * as React from "react";
import {
  ComposerPrimitive,
  unstable_useComposerInput,
  useAui,
  useAuiState,
  useThreadViewportStore,
  type Attachment,
  type CompleteAttachment,
} from "@assistant-ui/react";
import { PaperclipIcon } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import type { PendingTurn } from "./chat-thread.ts";
import { ComposerAttachments } from "./composer-attachments.tsx";
import { useComposerAttach } from "./composer-attach.ts";
import { focusThreadComposer } from "./composer-focus.ts";
import { ComposerEditor } from "./composer-input.tsx";
import { CommandPopover, CommandTriggers } from "./composer-popover.tsx";
import { useConversationPath, useDraftKeptWhenGone } from "./conversation-path.ts";
import { useConversationScope } from "./conversation-scope.ts";
import { namesSeveralAgents } from "./directive-send.ts";
import { IconButton } from "./icon-button.tsx";
import { RefusalAlert } from "./message-error.tsx";
import { DoneStaysNote } from "./own-message-actions.tsx";
import { NOTE_TEXT_CLASS } from "./phone-text.ts";
import { useChatHost } from "./runtime-context.ts";
import {
  DraftSkillsProvider,
  useConversationSkillsContext,
  useDraftSkillsOf,
} from "./use-conversation-skills.ts";
import { useLatest } from "./use-latest.ts";
import { PlaceContext } from "./version-place.ts";

const isComplete = (attachment: Attachment): attachment is CompleteAttachment =>
  attachment.status.type === "complete";

export function MessageEdit({
  turnId,
  refused,
  onClosed,
}: {
  turnId: string;
  refused: PendingTurn | undefined;
  /** Left without sending. */
  onClosed: () => void;
}) {
  const { t } = useChatHost();
  const aui = useAui();
  const composer = unstable_useComposerInput();
  const { locked, dismiss } = useConversationPath();
  const text = useAuiState((s) => s.composer.text);
  const attachments = useAuiState((s) => s.composer.attachments);
  const limitPending = useConversationScope().pending;
  const draftSkills = useDraftSkillsOf(useConversationSkillsContext()?.skills ?? null, text);
  const { pick } = useComposerAttach();
  const severalAgents = namesSeveralAgents(text);
  const empty = text.trim() === "" && attachments.length === 0;
  const blocked = locked || limitPending || severalAgents || empty;
  const issueId = React.useId();

  // Sent or cancelled: anything else that takes the field away is the thread leaving the message.
  const left = React.useRef(false);
  const root = React.useRef<HTMLFormElement>(null);
  const getHeld = useLatest({ text, attachments: attachments.filter(isComplete) });
  const getDraft = React.useCallback(() => (left.current ? null : getHeld()), [getHeld]);
  useDraftKeptWhenGone(getDraft);

  // Taller than the message it replaces: seen from its first line, in a thread at its bottom too.
  const { showHead } = React.useContext(PlaceContext);
  const viewport = useThreadViewportStore();
  React.useLayoutEffect(() => {
    if (!root.current) return;
    if (viewport.getState().isAtBottom) showHead(root.current, issueId);
    else void root.current.scrollIntoView({ block: "nearest" });
  }, [viewport, showHead, issueId]);

  const send = () => {
    if (blocked) return;
    left.current = true;
    focusThreadComposer(root.current);
    composer.send();
  };
  const cancel = () => {
    left.current = true;
    if (refused) dismiss(refused.localId);
    aui.composer().cancel();
    onClosed();
  };

  return (
    <ComposerPrimitive.Root
      ref={root}
      data-testid="message-edit"
      className="group/composer bg-card relative flex w-full flex-col gap-2 rounded-xl border px-3 py-2 shadow-sm"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        cancel();
      }}
    >
      <DraftSkillsProvider value={draftSkills}>
        <CommandTriggers>
          <CommandPopover />
          <ComposerAttachments />
          <ComposerEditor
            label={t("version.editField")}
            placeholder={t("version.editField")}
            // The person just asked for this field, on a phone too.
            autofocus
            cancelOnEscape={false}
            onEnter={send}
          />
          <DoneStaysNote turnId={turnId} />
          {refused && <RefusalAlert refusal={refused.refusal} />}
          <p
            id={issueId}
            role="status"
            className={severalAgents ? cn(NOTE_TEXT_CLASS, "text-destructive") : "sr-only"}
          >
            {severalAgents ? t("composer.oneAgentOnly") : ""}
          </p>
          <div className="flex items-center gap-2">
            <IconButton
              label={t("composer.attach")}
              disabled={!pick}
              onClick={() => pick?.()}
              className="mr-auto"
            >
              <PaperclipIcon />
            </IconButton>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-sm:h-10"
              onClick={cancel}
            >
              {t("common:btn.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              className="max-sm:h-10"
              disabled={blocked}
              aria-describedby={severalAgents ? issueId : undefined}
              onClick={send}
            >
              {t("composer.send")}
            </Button>
          </div>
        </CommandTriggers>
      </DraftSkillsProvider>
    </ComposerPrimitive.Root>
  );
}
