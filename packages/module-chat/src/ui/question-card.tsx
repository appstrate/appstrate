// SPDX-License-Identifier: Apache-2.0

/**
 * A question to the person, in the reply that asks it: the form that answers it, then what was
 * answered, which another version of the answer can change. The assistant's own is answered by what is
 * typed in the composer too (`in_message`), changed as any message is. That of an agent it launched
 * stands under the agent's line, as the agent wrote it, for as long as its run waits: the agent is
 * answered once, so a reply it went on from is read, never changed.
 */

import * as React from "react";
import { useAuiState, useThreadViewportStore } from "@assistant-ui/react";
import { Spinner } from "@appstrate/ui/components/spinner";
import { cn } from "@appstrate/ui/cn";
import { QuestionAnswers } from "@appstrate/ui/transcript/answer-lines";
import { QuestionForm } from "@appstrate/ui/transcript/question-form";
import type { RunFacts } from "@appstrate/ui/transcript/nested-run-host";
import { QuestionFrame } from "@appstrate/ui/transcript/question-frame";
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
  return <Card questions={questions} runId={asking} question={question ?? { phase: "waiting" }} />;
}

/** The `questions` the agent's run `runId` ends on for the person. */
export function AgentQuestionCard({
  runId,
  questions,
  agent,
  facts,
}: {
  runId: string;
  questions: readonly AskedQuestion[];
  /** Who asks. */
  agent: string;
  /** The run's row, once read. */
  facts: RunFacts | undefined;
}) {
  const question = useAuiState((s) => {
    const source = chatSourceOf(s.message);
    return source?.role === "assistant" ? questionIn(source, runId) : undefined;
  });
  if (!question) return null;
  const answered = facts?.answered === true;
  const settled = answered || (facts !== undefined && facts.status !== "input_required");
  let { phase } = question;
  // Without a reply on this card, the row alone says what became of it.
  if (settled && phase === "open") phase = answered ? "answered" : "closed";
  return (
    <Card
      questions={questions}
      runId={runId}
      question={{ ...question, phase }}
      agent={agent}
      settled={settled}
    />
  );
}

function Card({
  questions,
  runId,
  question,
  agent,
  settled = false,
}: {
  questions: readonly AskedQuestion[];
  /** The run that asks; `null` until its message is stored. */
  runId: string | null;
  question: Omit<QuestionState, "runId">;
  /** The agent that asks; the assistant does without. */
  agent?: string;
  /** That agent went on, or was abandoned: the server refuses any other reply. */
  settled?: boolean;
}) {
  const { t } = useChatHost();
  const canWrite = useConversationTurnCan()("chat:write");
  const { answer, resend, dismiss, keepDraft, locked } = useConversationPath();
  const card = React.useRef<HTMLElement>(null);
  const change = useFocusWhenDrawn<HTMLButtonElement>();
  const [drafts, setDrafts] = React.useState<readonly QuestionAnswer[]>([]);
  const { phase, outcome, answeredBy } = question;
  const refused = settled ? undefined : question.refused;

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
  // The agent went on from it meanwhile.
  if (settled && changing !== null) {
    setSeen((held) => ({ ...held, elsewhere: true }));
    setChanging(null);
  }

  const give = (said: QuestionReply) => {
    if (runId === null) return;
    answer(runId, said);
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
  // An agent's may wait far above.
  const endsThread = useAuiState((s) => s.message.isLast);
  React.useLayoutEffect(() => {
    if (asks && endsThread && card.current && viewport.getState().isAtBottom)
      showHead(card.current, runId ?? "");
  }, [asks, endsThread, viewport, showHead, runId]);

  const answering = asks || changing !== null;
  const count = questions.length;
  const title =
    agent === undefined
      ? t(answering ? "question.title" : "question.titleAsked", { count })
      : t(answering ? "question.agentTitle" : "question.agentTitleAsked", { count, agent });

  return (
    <QuestionFrame
      ref={card}
      tabIndex={-1}
      title={title}
      heading="h3"
      data-testid="question-card"
      data-phase={phase}
      {...turnAnchor(answeredBy)}
      className="my-2 outline-none"
      actions={
        <>
          {phase === "sending" && <Spinner aria-hidden className="mt-0.5 size-4" />}
          {phase === "answered" && answeredBy !== undefined && changing === null && (
            <OwnMessageActions
              turnId={answeredBy}
              final={settled}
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
        </>
      }
    >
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
        {filling ? null : statusOf(question, agent !== undefined, elsewhere && !settled, t)}
      </p>
      {refused && (
        // The form sends again itself, with what it now holds.
        <RefusalAlert
          refusal={refused.refusal}
          onRetry={filling ? undefined : () => resend(refused.localId)}
        />
      )}
    </QuestionFrame>
  );
}

function statusOf(
  { phase, outcome }: Omit<QuestionState, "runId">,
  ofAgent: boolean,
  elsewhere: boolean,
  t: ChatTranslate,
): string | null {
  if (phase === "sending") return t("question.sending");
  if (phase === "closed")
    return t(ofAgent ? "question.agentClosed" : "common:apiError.chat_question_closed");
  if (phase === "answered" && !outcome)
    return t(ofAgent ? "question.inConversation" : "common:apiError.run_already_answered");
  if (phase !== "answered" || !outcome) return null;
  if ("in_message" in outcome) return t("transcript.question.inMessage");
  const said = "skipped" in outcome ? t("transcript.question.skipped") : null;
  return elsewhere ? [said, t("question.elsewhere")].filter(Boolean).join(" ") : said;
}
