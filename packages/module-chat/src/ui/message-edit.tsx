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
  useAuiState,
  type Attachment,
  type CompleteAttachment,
} from "@assistant-ui/react";
import { PaperclipIcon } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { COMPOSER_FRAME_CLASS } from "@appstrate/ui/transcript/turn";
import type { PendingTurn } from "./chat-thread.ts";
import { ComposerAttachments } from "./composer-attachments.tsx";
import { useComposerAttach } from "./composer-attach.ts";
import { ComposerEditor } from "./composer-input.tsx";
import { CommandPopover, CommandTriggers } from "./composer-popover.tsx";
import { useConversationPath } from "./conversation-path.ts";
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
import { useEditPlace } from "./use-message-edit.ts";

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
  const composer = unstable_useComposerInput();
  const { locked } = useConversationPath();
  const text = useAuiState((s) => s.composer.text);
  const attachments = useAuiState((s) => s.composer.attachments);
  const limitPending = useConversationScope().pending;
  const draftSkills = useDraftSkillsOf(useConversationSkillsContext()?.skills ?? null, text);
  const { pick } = useComposerAttach();
  const severalAgents = namesSeveralAgents(text);
  const empty = text.trim() === "" && attachments.length === 0;
  const blocked = locked || limitPending || severalAgents || empty;
  const issueId = React.useId();

  const { root, cancel, leave, onKeyDown } = useEditPlace<HTMLFormElement>(
    { text, attachments: attachments.filter(isComplete) },
    refused,
    onClosed,
  );

  const send = () => {
    if (blocked) return;
    leave();
    composer.send();
  };

  return (
    <ComposerPrimitive.Root
      ref={root}
      data-testid="message-edit"
      className={cn(COMPOSER_FRAME_CLASS, "group/composer relative gap-2")}
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      onKeyDown={onKeyDown}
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
