// SPDX-License-Identifier: Apache-2.0

/**
 * A question to the person, in the reply that asks it: the form that answers it, then what was
 * answered, which another version of the answer can change. The assistant's own is answered by what is
 * typed in the composer too (`in_message`), changed as any message is. That of an agent it launched
 * stands under the agent's line, as the agent wrote it, for as long as its run waits.
 */

import * as React from "react";
import { useAuiState, useThreadViewportStore } from "@assistant-ui/react";
import { MessageCircleQuestionIcon } from "lucide-react";
import { Spinner } from "@appstrate/ui/components/spinner";
import { cn } from "@appstrate/ui/cn";
import { QuestionAnswers } from "@appstrate/ui/transcript/answer-lines";
import { QuestionForm } from "@appstrate/ui/transcript/question-form";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import {
  askedQuestions,
  type AskedQuestion,
  type QuestionAnswer,
  type QuestionOutcome,
  type QuestionReply,
} from "@appstrate/core/question";
import { chatSourceOf, questionIn, type QuestionState } from "./chat-thread.ts";
import { useConversationPath, useDraftKeptWhenGone } from "./conversation-path.ts";
import { useConversationTurnCan } from "./conversation-scope.ts";
import { RefusalAlert } from "./message-error.tsx";
import { DoneStaysNote, OwnMessageActions } from "./own-message-actions.tsx";
import { NOTE_TEXT_CLASS } from "./phone-text.ts";
import { useChatHost, type ChatTranslate } from "./runtime-context.ts";
import { LoadingLine } from "./thinking-status.tsx";
import { CARD_ACTION_BAR_CLASS, CARD_ACTION_ROW_CLASS } from "./touch-targets.ts";
import { useFocusWhenDrawn } from "./use-focus-when-drawn.ts";
import { useLatest } from "./use-latest.ts";
import { useAwaited } from "./use-run-status.ts";
import { PlaceContext, turnAnchor } from "./version-place.ts";

const draftsOf = (outcome: QuestionOutcome | undefined) =>
  outcome && "answers" in outcome ? outcome.answers : [];

/** The person's own words in `drafts`; `null` for none. */
function wordsOf(drafts: readonly QuestionAnswer[]) {
  const text = drafts.flatMap(({ text }) => text?.trim() || []).join("\n\n");
  return text ? { text, attachments: [] } : null;
}

export function QuestionCard({ item }: { item: ToolCallItem }) {
  const question = useAuiState((s) => {
    const source = chatSourceOf(s.message);
    return source?.role === "assistant" ? source.question : undefined;
  });
  const asking = useAuiState((s) => chatSourceOf(s.message)?.turnId ?? null);
  const questions = React.useMemo(() => askedQuestions(item.arguments), [item.arguments]);
  // Its questions are still being written.
  if (questions.length === 0) return item.state === "running" ? <LoadingLine /> : null;
  return (
    <Card
      questions={questions}
      asking={asking}
      question={
        question?.callId === item.callId
          ? question
          : { callId: item.callId, count: questions.length, phase: "waiting" }
      }
    />
  );
}

/** The `questions` the run of the call `callId` ends on for the person; `agent` names who asks. */
export function AgentQuestionCard({
  callId,
  questions,
  agent,
}: {
  callId: string;
  questions: readonly AskedQuestion[];
  agent: string;
}) {
  const question = useAuiState((s) => {
    const source = chatSourceOf(s.message);
    return source?.role === "assistant" ? questionIn(source, callId) : undefined;
  });
  const asking = useAuiState((s) => chatSourceOf(s.message)?.turnId ?? null);
  const awaited = useAwaited(question?.run?.id, question?.run?.since);
  if (!question) return null;
  // Answered or abandoned otherwise than on this card.
  const phase = question.phase === "open" ? awaited : question.phase;
  return (
    <Card
      questions={questions}
      asking={asking}
      question={phase === question.phase ? question : { ...question, phase }}
      agent={agent}
    />
  );
}

function Card({
  questions,
  asking,
  question,
  agent,
}: {
  questions: readonly AskedQuestion[];
  asking: string | null;
  question: QuestionState;
  /** The agent that asks; the assistant does without. */
  agent?: string;
}) {
  const { t } = useChatHost();
  const canWrite = useConversationTurnCan()("chat:write");
  const { answer, resend, dismiss, keepDraft, locked } = useConversationPath();
  const titleId = React.useId();
  const card = React.useRef<HTMLElement>(null);
  const change = useFocusWhenDrawn<HTMLButtonElement>();
  const [drafts, setDrafts] = React.useState<readonly QuestionAnswer[]>([]);
  const { phase, outcome, answeredBy, refused } = question;

  // The answer being changed.
  const [changing, setChanging] = React.useState<string | null>(null);

  // What this card sent, from the form or by saying an answer again, to tell one given elsewhere: in
  // another tab, or by a plain message.
  const sending = phase === "sending" ? outcome : undefined;
  const [seen, setSeen] = React.useState({ phase, answeredBy, sent: sending, elsewhere: false });
  if (seen.phase !== phase || seen.answeredBy !== answeredBy) {
    const elsewhere =
      (seen.phase === "open" || seen.phase === "sending" || changing !== null) &&
      (phase === "closed" ||
        (phase === "answered" && JSON.stringify(seen.sent) !== JSON.stringify(outcome)));
    setSeen({ phase, answeredBy, sent: sending ?? seen.sent, elsewhere });
    // Another answer took the place of the one being changed.
    if (answeredBy !== undefined && answeredBy !== changing) setChanging(null);
  }

  const give = (said: QuestionReply) => {
    if (asking === null) return;
    answer(asking, question.callId, said);
    // The control that held the focus goes away with the form.
    card.current?.focus({ preventScroll: true });
  };
  const filling = canWrite && (phase === "open" || (phase === "answered" && changing !== null));
  const waiting = canWrite && phase === "waiting";

  // What was said elsewhere took the form away: what was typed in it goes to the composer, which
  // takes the focus with it; without a word, the focus stays on the card.
  const getWords = useLatest(wordsOf(drafts));
  const { elsewhere } = seen;
  React.useEffect(() => {
    if (!elsewhere) return;
    const words = getWords();
    if (words) keepDraft(words);
    if (document.activeElement !== document.body) return;
    card.current?.focus({ preventScroll: true });
  }, [elsewhere, getWords, keepDraft]);
  const getFilling = useLatest(filling);
  useDraftKeptWhenGone(
    React.useCallback(() => (getFilling() ? getWords() : null), [getFilling, getWords]),
  );

  // A thread at its bottom shows the question it now ends on from its head.
  const { showHead } = React.useContext(PlaceContext);
  const viewport = useThreadViewportStore();
  const asks = phase === "open" || phase === "waiting";
  const { callId } = question;
  // An agent's may wait far above.
  const endsThread = useAuiState((s) => s.message.isLast);
  React.useLayoutEffect(() => {
    if (asks && endsThread && card.current && viewport.getState().isAtBottom)
      showHead(card.current, `${asking}:${callId}`);
  }, [asks, endsThread, viewport, showHead, asking, callId]);

  const answering = asks || changing !== null;
  const count = questions.length;
  const title =
    agent === undefined
      ? t(answering ? "question.title" : "question.titleAsked", { count })
      : t(answering ? "question.agentTitle" : "question.agentTitleAsked", { count, agent });

  return (
    <section
      ref={card}
      tabIndex={-1}
      aria-labelledby={titleId}
      data-testid="question-card"
      data-phase={phase}
      {...turnAnchor(answeredBy)}
      className="border-border bg-card my-2 flex min-w-0 flex-col gap-4 rounded-lg border p-4 text-sm outline-none"
    >
      {/* The actions stay on the title's line: they come and go with the reply, and move nothing. */}
      <div className="flex flex-wrap items-start justify-end gap-x-2">
        <h3 id={titleId} className="flex min-w-0 flex-1 basis-48 items-start gap-2 font-medium">
          <MessageCircleQuestionIcon
            aria-hidden
            className="text-muted-foreground mt-0.5 size-4 shrink-0"
          />
          {title}
        </h3>
        {phase === "sending" && <Spinner aria-hidden className="mt-0.5 size-4" />}
        {phase === "answered" && answeredBy !== undefined && changing === null && (
          <OwnMessageActions
            turnId={answeredBy}
            rowClassName={CARD_ACTION_ROW_CLASS}
            className={CARD_ACTION_BAR_CLASS}
            editLabel={t("question.change")}
            editRef={change.attach}
            onEdit={() => {
              setDrafts(draftsOf(outcome));
              setChanging(answeredBy);
              card.current?.focus({ preventScroll: true });
            }}
          />
        )}
      </div>
      {filling || waiting ? (
        <QuestionForm
          questions={questions}
          drafts={drafts}
          onDrafts={setDrafts}
          // The message that asks still runs: nothing to press yet.
          disabled={locked || waiting}
          onReply={give}
          onCancel={
            changing === null
              ? undefined
              : () => {
                  if (refused) dismiss(refused.localId);
                  setChanging(null);
                  change.ask();
                }
          }
          note={
            <>
              {agent !== undefined && (
                <p className={cn("text-muted-foreground", NOTE_TEXT_CLASS)}>
                  {t("question.agentNote")}
                </p>
              )}
              {changing !== null && <DoneStaysNote turnId={changing} />}
            </>
          }
        />
      ) : (
        <QuestionAnswers questions={questions} outcome={outcome} />
      )}
      <p
        role="status"
        className={phase === "sending" ? "sr-only" : "text-muted-foreground empty:hidden"}
      >
        {filling ? null : statusOf(question, elsewhere, t)}
      </p>
      {refused && (
        // The form sends again itself, with what it now holds.
        <RefusalAlert
          refusal={refused.refusal}
          onRetry={filling ? undefined : () => resend(refused.localId)}
        />
      )}
    </section>
  );
}

function statusOf(
  { phase, outcome, count, run }: QuestionState,
  elsewhere: boolean,
  t: ChatTranslate,
): string | null {
  if (phase === "sending") return t("question.sending");
  if (phase === "closed")
    return t(run ? "question.agentClosed" : "common:apiError.chat_question_closed");
  if (phase === "answered" && !outcome)
    return t(run ? "question.inConversation" : "common:apiError.run_already_answered");
  if (phase !== "answered" || !outcome) return null;
  if ("in_message" in outcome) return t("question.inMessage");
  const said = "skipped" in outcome ? t("question.skipped", { count }) : null;
  return elsewhere ? [said, t("question.elsewhere")].filter(Boolean).join(" ") : said;
}
