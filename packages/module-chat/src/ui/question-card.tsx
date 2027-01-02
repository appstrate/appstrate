// SPDX-License-Identifier: Apache-2.0

/**
 * A question to the person, in the reply that asks it: the form that answers it, which stays once it
 * was, out of use and filled with the answer, for the thread not to move. What was answered is also a
 * message of the person (`UserMessage`). The assistant's own is answered by what is typed in the
 * composer too, and its answer is changed as any message is. That of an agent it launched stands
 * under the agent's line, as the agent wrote it, and waits for as long as its run does.
 */

import * as React from "react";
import { useAuiState, useThreadViewportStore } from "@assistant-ui/react";
import { cn } from "@appstrate/ui/cn";
import { draftsOf } from "@appstrate/ui/transcript/question-drafts";
import { QuestionForm } from "@appstrate/ui/transcript/question-form";
import type { RunFacts } from "@appstrate/ui/transcript/nested-run-host";
import { QuestionFrame } from "@appstrate/ui/transcript/question-frame";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { askedQuestions, type AskedQuestion, type QuestionAnswer } from "@appstrate/core/question";
import { chatSourceOf, questionIn } from "./chat-thread.ts";
import { useConversationPath, useMessageLeft } from "./conversation-path.ts";
import { useConversationTurnCan } from "./conversation-scope.ts";
import { focusThreadComposer } from "./focus-composer.ts";
import { RefusalAlert } from "./message-error.tsx";
import { NOTE_TEXT_CLASS } from "./phone-text.ts";
import { useChatHost } from "./runtime-context.ts";
import { ownWords } from "./turn-retry.ts";
import { useLatest } from "./use-latest.ts";
import { isSettled } from "./use-run-status.ts";
import { PlaceContext } from "./version-place.ts";

/** The question the message itself ends on. */
export function OwnQuestionCard({ item }: { item: ToolCallItem }) {
  const runId = useAuiState((s) => chatSourceOf(s.message)?.turnId ?? null);
  const questions = React.useMemo(() => askedQuestions(item.arguments), [item.arguments]);
  // Its arguments hold no question to draw.
  if (questions.length === 0) return null;
  return <QuestionCard runId={runId} questions={questions} />;
}

/** The `questions` the run `runId` ends on for the person. */
export function QuestionCard({
  runId,
  questions,
  agent,
  facts,
}: {
  /** `null` until its message is stored. */
  runId: string | null;
  questions: AskedQuestion[];
  /** The agent that asks; the assistant does without. */
  agent?: string;
  /** That agent's run, once its row is read. */
  facts?: RunFacts | undefined;
}) {
  const { t } = useChatHost();
  const canWrite = useConversationTurnCan()("chat:write");
  const { answer, keepDraft, locked } = useConversationPath();
  const card = React.useRef<HTMLElement>(null);
  const [drafts, setDrafts] = React.useState<readonly QuestionAnswer[]>([]);
  const question = useAuiState((s) => {
    const source = chatSourceOf(s.message);
    return source?.role === "assistant" && runId ? questionIn(source, runId) : undefined;
  });
  let phase = question?.phase ?? "waiting";
  // Without an answer in this thread, the row alone says what became of an agent's.
  if (phase === "open" && isSettled(facts)) phase = facts?.answered ? "elsewhere" : "closed";
  const asks = phase === "open" || phase === "waiting";

  // An answer given elsewhere empties the form: what was typed in it goes to the composer. This
  // card's own, unless the server refuses it, is the message that follows.
  const asked = React.useRef(asks);
  const sent = React.useRef(false);
  const getWords = useLatest(ownWords(drafts));
  const refused = question?.refused !== undefined;
  React.useEffect(() => {
    if (asked.current === asks && (asks || !refused)) return;
    asked.current = asks;
    const given = sent.current;
    sent.current = false;
    if (asks || given) return;
    const words = getWords();
    if (runId) keepDraft({ text: words, runId });
    setDrafts((held) => held.map((answer) => ({ ...answer, text: "" })));
    const focused = document.activeElement;
    if (focused !== document.body && !card.current?.contains(focused)) return;
    card.current?.focus({ preventScroll: true });
    if (words) focusThreadComposer(card.current);
  }, [asks, refused, getWords, keepDraft, runId]);
  useMessageLeft(() => {
    if (asks && runId) keepDraft({ text: ownWords(drafts), runId });
  });

  // A thread at its bottom shows the question it now ends on from its head.
  const { showHead } = React.useContext(PlaceContext);
  const viewport = useThreadViewportStore();
  // An agent's may wait far above.
  const endsThread = useAuiState((s) => s.message.isLast);
  React.useLayoutEffect(() => {
    if (asks && endsThread && card.current && viewport.getState().isAtBottom)
      showHead(card.current, runId ?? "");
  }, [asks, endsThread, viewport, showHead, runId]);

  // Asked of an agent, by a run it launched: not the person's.
  if (agent !== undefined && !question) return null;
  const count = questions.length;
  const title =
    agent === undefined
      ? t("question.title", { count })
      : t("question.agentTitle", { count, agent });

  return (
    <QuestionFrame
      ref={card}
      tabIndex={-1}
      title={title}
      heading="h3"
      data-testid="question-card"
      data-phase={phase}
      className="my-2 outline-none"
    >
      <QuestionForm
        questions={questions}
        drafts={asks ? drafts : draftsOf(question?.reply)}
        onDrafts={setDrafts}
        // While the message that asks still runs, there is nothing to press yet.
        disabled={locked || phase !== "open" || !canWrite}
        onReply={(reply) => {
          if (runId === null) return;
          sent.current = true;
          answer({ type: "agent_answer", runId, agent: agent ?? "", questions, reply });
          // The control that held the focus is out of use from now on.
          card.current?.focus({ preventScroll: true });
          focusThreadComposer(card.current);
        }}
        note={
          agent !== undefined && (
            <p className={cn("text-muted-foreground", NOTE_TEXT_CLASS)}>
              {t("question.agentNote")}
            </p>
          )
        }
      />
      <p role="status" className="text-muted-foreground empty:hidden">
        {phase === "closed" &&
          t(agent === undefined ? "common:apiError.chat_question_closed" : "question.agentClosed")}
        {phase === "elsewhere" &&
          t(
            agent === undefined
              ? "common:apiError.run_already_answered"
              : "question.inConversation",
          )}
      </p>
      {/* The form sends again itself, with what it now holds. */}
      {asks && question?.refused && (
        <RefusalAlert refusal={question.refused.refusal} ofAgent={agent !== undefined} />
      )}
    </QuestionFrame>
  );
}
