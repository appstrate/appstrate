// SPDX-License-Identifier: Apache-2.0

/**
 * An answer being changed, in the place of its message as any message is (`message-edit.tsx`): the
 * form of its question, filled with what was answered, or with what the server refused. An agent
 * may go on from the answer meanwhile, which can then change no more.
 */

import * as React from "react";
import { useAui } from "@assistant-ui/react";
import { QuestionForm } from "@appstrate/ui/transcript/question-form";
import type { QuestionAnswer } from "@appstrate/core/question";
import type { AgentAnswerPart } from "@appstrate/core/transcript";
import { answerIn, type PendingTurn } from "./chat-thread.ts";
import { ownWords, useConversationPath } from "./conversation-path.ts";
import { RefusalAlert } from "./message-error.tsx";
import { DoneStaysNote } from "./own-message-actions.tsx";
import { AgentNote } from "./question-card.tsx";
import { useChatHost } from "./runtime-context.ts";
import { useEditPlace } from "./use-message-edit.ts";

const answersIn = ({ reply }: AgentAnswerPart): readonly QuestionAnswer[] =>
  "answers" in reply ? reply.answers : [];

export function AnswerEdit({
  turnId,
  given,
  refused,
  final,
  onClosed,
}: {
  turnId: string;
  given: AgentAnswerPart;
  refused: PendingTurn | undefined;
  /** The answer can change no more. */
  final: boolean;
  /** Left without sending. */
  onClosed: () => void;
}) {
  const { t } = useChatHost();
  const aui = useAui();
  const { locked, answer, keepDraft } = useConversationPath();
  const [opened] = React.useState(() => answersIn(given));
  const [drafts, setDrafts] = React.useState(() =>
    refused ? answersIn(answerIn(refused.parts) ?? given) : opened,
  );
  const words = drafts === opened ? null : ownWords(drafts);
  const { root, cancel, leave, onKeyDown } = useEditPlace<HTMLDivElement>(words, refused, onClosed);
  // The button that opened it is gone.
  React.useLayoutEffect(() => root.current?.focus({ preventScroll: true }), [root]);

  const close = React.useEffectEvent(() => {
    if (words) keepDraft(words);
    cancel();
  });
  React.useEffect(() => {
    if (final) close();
  }, [final]);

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
          leave();
          aui.composer().cancel();
          answer({ ...given, reply }, turnId);
        }}
        onCancel={cancel}
        note={
          <>
            {given.agent && <AgentNote />}
            <DoneStaysNote turnId={turnId} />
            {refused && <RefusalAlert refusal={refused.refusal} />}
          </>
        }
      />
    </div>
  );
}
