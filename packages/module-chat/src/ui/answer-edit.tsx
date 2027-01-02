// SPDX-License-Identifier: Apache-2.0

/**
 * An answer to the assistant being changed, in the place of its message as any message is
 * (`message-edit.tsx`): the form of its question, filled with what was answered, or with what the
 * server refused.
 */

import * as React from "react";
import { draftsOf } from "@appstrate/ui/transcript/question-drafts";
import { QuestionForm } from "@appstrate/ui/transcript/question-form";
import type { AgentAnswerPart } from "@appstrate/core/transcript";
import { answerIn, type PendingTurn } from "./chat-thread.ts";
import { useConversationPath, useMessageLeft } from "./conversation-path.ts";
import { RefusalAlert } from "./message-error.tsx";
import { DoneStaysNote } from "./own-message-actions.tsx";
import { useChatHost } from "./runtime-context.ts";
import { ownWords } from "./turn-retry.ts";
import { useEditPlace } from "./use-message-edit.ts";

export function AnswerEdit({
  turnId,
  given,
  refused,
  onClosed,
}: {
  turnId: string;
  given: AgentAnswerPart;
  refused: PendingTurn | undefined;
  /** Left without sending. */
  onClosed: () => void;
}) {
  const { t } = useChatHost();
  const { locked, answer, keepDraft } = useConversationPath();
  const [opened] = React.useState(() => draftsOf(given.reply));
  const [drafts, setDrafts] = React.useState(() =>
    refused ? draftsOf((answerIn(refused.parts) ?? given).reply) : opened,
  );
  const { root, cancel, leave, onKeyDown } = useEditPlace(refused, onClosed);
  const sent = React.useRef(false);
  useMessageLeft(() => {
    if (!sent.current && drafts !== opened)
      keepDraft({ text: ownWords(drafts), runId: given.runId });
  });
  // The button that opened it is gone.
  React.useLayoutEffect(() => root.current?.focus({ preventScroll: true }), [root]);

  return (
    <div
      ref={root}
      role="group"
      tabIndex={-1}
      aria-label={t("question.change")}
      data-testid="answer-edit"
      className="bg-card w-full rounded-xl border p-4 text-sm shadow-sm outline-none"
      onKeyDown={onKeyDown}
    >
      <QuestionForm
        questions={given.questions}
        drafts={drafts}
        onDrafts={setDrafts}
        disabled={locked}
        onReply={(reply) => {
          sent.current = true;
          leave();
          answer({ ...given, reply }, turnId);
        }}
        onCancel={cancel}
        note={
          <>
            <DoneStaysNote turnId={turnId} />
            {refused && <RefusalAlert refusal={refused.refusal} />}
          </>
        }
      />
    </div>
  );
}
