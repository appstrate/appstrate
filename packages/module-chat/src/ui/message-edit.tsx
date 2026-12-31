// SPDX-License-Identifier: Apache-2.0

/**
 * A sent message being edited, in its place, in the box every message has. What it sends is another
 * version of the message; a send the server refused opens it again on what was typed, and a message
 * that leaves the thread meanwhile hands its draft to the composer.
 */

import { useAui } from "@assistant-ui/react";
import { Button } from "@appstrate/ui/components/button";
import { AttachButton } from "@appstrate/ui/composer/attach-button";
import { AssistantComposer } from "./assistant-composer.tsx";
import type { PendingTurn } from "./chat-thread.ts";
import { useConversationPath } from "./conversation-path.ts";
import { RefusalAlert } from "./message-error.tsx";
import { useChatHost } from "./runtime-context.ts";
import { useAssistantComposer } from "./use-assistant-composer.ts";
import { editDraftKey, useEditPlace } from "./use-message-edit.ts";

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
  const { t, drafts } = useChatHost();
  const aui = useAui();
  const { locked, didSince } = useConversationPath();
  const draftKey = editDraftKey(turnId);
  const { root, cancel, leave, onKeyDown } = useEditPlace(refused, () => {
    drafts.end(draftKey);
    onClosed();
  });
  const { composer, message } = useAssistantComposer({
    draftKey,
    heldBy: () => (locked ? t("version.locked") : undefined),
    send: (edited) => {
      const { id: sourceId, parentId } = aui.message().getState();
      leave();
      aui.thread().append({ ...edited, sourceId, parentId });
    },
  });
  return (
    <div
      ref={root}
      data-testid="message-edit"
      className="flex w-full flex-col gap-2"
      onKeyDown={onKeyDown}
    >
      <AssistantComposer
        composer={composer}
        message={message}
        label={t("version.editField")}
        // The person just asked for this field, on a phone too.
        autofocus
        attach={<AttachButton composer={composer} hint={t("composer.attachHint")} />}
        actions={
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="desktop-pointer:h-8 h-11"
            onClick={cancel}
          >
            {t("common:btn.cancel")}
          </Button>
        }
        action={{ label: t("composer.send") }}
        note={didSince(turnId) && t("version.doneStays")}
      />
      {refused && <RefusalAlert refusal={refused.refusal} />}
    </div>
  );
}
