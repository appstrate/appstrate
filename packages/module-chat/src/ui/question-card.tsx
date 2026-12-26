// SPDX-License-Identifier: Apache-2.0

/**
 * The assistant's question to the person, in the reply that asks it: its choices, a free answer and
 * a way to skip it, then what was answered, which another version of the answer can change. What is
 * typed in the composer answers it too (`in_message`), and is changed as any message is.
 */

import * as React from "react";
import { useAuiState, useThreadViewportStore } from "@assistant-ui/react";
import { MessageCircleQuestionIcon } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from "@appstrate/ui/components/field";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import { Spinner } from "@appstrate/ui/components/spinner";
import { Textarea } from "@appstrate/ui/components/textarea";
import { AnswerLines } from "@appstrate/ui/transcript/answer-lines";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import {
  ANSWER_TEXT_MAX_CHARS,
  askedQuestions,
  type AskedQuestion,
  type QuestionAnswer,
  type QuestionOutcome,
} from "@appstrate/core/question";
import { chatSourceOf, type QuestionState } from "./chat-thread.ts";
import { useConversationPath, useDraftKeptWhenGone, type CardAnswer } from "./conversation-path.ts";
import { useConversationTurnCan } from "./conversation-scope.ts";
import { RefusalAlert } from "./message-error.tsx";
import { DoneStaysNote, OwnMessageActions } from "./own-message-actions.tsx";
import { useChatHost, type ChatTranslate } from "./runtime-context.ts";
import { LoadingLine } from "./thinking-status.tsx";
import { CARD_ACTION_BAR_CLASS, CARD_ACTION_ROW_CLASS } from "./touch-targets.ts";
import { useResendTurn } from "./turn-retry.ts";
import { useFocusWhenDrawn } from "./use-focus-when-drawn.ts";
import { useLatest } from "./use-latest.ts";
import { PlaceContext, turnAnchor } from "./version-place.ts";

/** What is filled in for one question. */
interface Draft {
  choices: readonly string[];
  text: string;
}

const EMPTY: Draft = { choices: [], text: "" };
const says = ({ choices, text }: Draft) => choices.length > 0 || text.trim() !== "";

/** The answers `drafts` give, one per question; `null` while they say nothing. */
function answersOf(questions: readonly AskedQuestion[], drafts: readonly Draft[]) {
  if (!drafts.some(says)) return null;
  return questions.map((_, index): QuestionAnswer => {
    const { choices, text } = drafts[index] ?? EMPTY;
    return {
      ...(choices.length > 0 ? { choices: [...choices] } : {}),
      ...(text.trim() ? { text: text.trim() } : {}),
    };
  });
}

function draftsOf(outcome: QuestionOutcome | undefined): Draft[] {
  return outcome && "answers" in outcome
    ? outcome.answers.map(({ choices = [], text = "" }) => ({ choices, text }))
    : [];
}

/** The person's own words in `drafts`; `null` for none. */
function wordsOf(drafts: readonly Draft[]) {
  const text = drafts.flatMap(({ text }) => text.trim() || []).join("\n\n");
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
        question?.callId === item.callId ? question : { callId: item.callId, phase: "waiting" }
      }
    />
  );
}

function Card({
  questions,
  asking,
  question,
}: {
  questions: readonly AskedQuestion[];
  asking: string | null;
  question: QuestionState;
}) {
  const { t } = useChatHost();
  const canWrite = useConversationTurnCan()("chat:write");
  const { answer, dismiss, keepDraft } = useConversationPath();
  const resend = useResendTurn();
  const titleId = React.useId();
  const card = React.useRef<HTMLElement>(null);
  const change = useFocusWhenDrawn<HTMLButtonElement>();
  const [drafts, setDrafts] = React.useState<readonly Draft[]>([]);
  const { phase, outcome, answeredBy, refused } = question;

  // The answer being changed.
  const [changing, setChanging] = React.useState<string | null>(null);

  // What this tab sent, from the form or by saying an answer again, to tell one given in another tab.
  const sending = phase === "sending" ? outcome : undefined;
  const [seen, setSeen] = React.useState({ phase, answeredBy, sent: sending, elsewhere: false });
  if (seen.phase !== phase || seen.answeredBy !== answeredBy) {
    const elsewhere =
      phase === "answered" &&
      answeredBy !== undefined &&
      (seen.phase === "open" || seen.phase === "sending" || changing !== null) &&
      JSON.stringify(seen.sent) !== JSON.stringify(outcome);
    setSeen({ phase, answeredBy, sent: sending ?? seen.sent, elsewhere });
    // Another answer took the place of the one being changed.
    if (answeredBy !== undefined && answeredBy !== changing) setChanging(null);
  }

  const give = (said: CardAnswer) => {
    if (asking === null) return;
    answer(asking, said);
    // The control that held the focus goes away with the form.
    card.current?.focus({ preventScroll: true });
  };
  const filling = canWrite && (phase === "open" || (phase === "answered" && changing !== null));
  const waiting = canWrite && phase === "waiting";

  // Another tab's answer took the form away: what was typed in it goes to the composer, which takes
  // the focus with it; without a word, the focus stays on the card.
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
  React.useLayoutEffect(() => {
    if (asks && card.current && viewport.getState().isAtBottom)
      showHead(card.current, `${asking}:${callId}`);
  }, [asks, viewport, showHead, asking, callId]);

  const title = t(asks || changing !== null ? "question.title" : "question.titleAsked", {
    count: questions.length,
  });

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
          waiting={waiting}
          onAnswer={give}
          onCancel={
            changing === null
              ? undefined
              : () => {
                  if (refused) dismiss(refused.localId);
                  setChanging(null);
                  change.ask();
                }
          }
          note={changing !== null && <DoneStaysNote turnId={changing} />}
        />
      ) : (
        <Answers questions={questions} outcome={outcome} />
      )}
      <p
        role="status"
        className={phase === "sending" ? "sr-only" : "text-muted-foreground empty:hidden"}
      >
        {filling ? null : statusOf(question, questions.length, elsewhere, t)}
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
  { phase, outcome }: QuestionState,
  count: number,
  elsewhere: boolean,
  t: ChatTranslate,
): string | null {
  if (phase === "sending") return t("question.sending");
  if (phase === "closed") return t("common:apiError.chat_question_closed");
  if (phase !== "answered" || !outcome) return null;
  if ("in_message" in outcome) return t("question.inMessage");
  const said = "skipped" in outcome ? t("question.skipped", { count }) : null;
  return elsewhere ? [said, t("question.elsewhere")].filter(Boolean).join(" ") : said;
}

/** The questions with what was answered to each, or the choices nobody took. */
function Answers({
  questions,
  outcome,
}: {
  questions: readonly AskedQuestion[];
  outcome: QuestionOutcome | undefined;
}) {
  const answers = outcome && "answers" in outcome ? outcome.answers : null;
  return (
    <dl className="flex flex-col gap-4">
      {questions.map(({ question, choices }, index) => {
        return (
          <div key={index} className="flex min-w-0 flex-col gap-1">
            <dt className={answers ? "text-muted-foreground break-words" : "break-words"}>
              {question}
            </dt>
            {answers ? (
              <dd>
                <AnswerLines answer={answers[index] ?? {}} />
              </dd>
            ) : (
              choices?.map(({ label }) => (
                <dd key={label} className="text-muted-foreground break-words">
                  {label}
                </dd>
              ))
            )}
          </div>
        );
      })}
    </dl>
  );
}

function QuestionForm({
  questions,
  drafts,
  onDrafts,
  waiting,
  onAnswer,
  onCancel,
  note,
}: {
  questions: readonly AskedQuestion[];
  drafts: readonly Draft[];
  onDrafts: (drafts: readonly Draft[]) => void;
  /** The message that asks still runs: nothing to press yet. */
  waiting: boolean;
  onAnswer: (answer: CardAnswer) => void;
  /** Keeps the answer that is being changed. */
  onCancel?: () => void;
  note: React.ReactNode;
}) {
  const { t } = useChatHost();
  const disabled = useConversationPath().locked || waiting;
  const answers = answersOf(questions, drafts);
  const fill = (index: number, draft: Partial<Draft>) =>
    questions.map((_, at) => {
      const held = drafts[at] ?? EMPTY;
      return at === index ? { ...held, ...draft } : held;
    });
  const [only] = questions;
  // A click on the one question's choice answers it, unless words of their own were typed too.
  const oneClick =
    questions.length === 1 && !only?.multiple && (drafts[0] ?? EMPTY).text.trim() === "";
  return (
    <form
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (answers && !disabled) onAnswer({ answers });
      }}
    >
      {questions.map((asked, index) => (
        <QuestionField
          key={index}
          asked={asked}
          draft={drafts[index] ?? EMPTY}
          disabled={disabled}
          onDraft={(draft) => onDrafts(fill(index, draft))}
          onTake={
            oneClick
              ? (label) => {
                  onDrafts(fill(index, { choices: [label] }));
                  onAnswer({ answers: [{ choices: [label] }] });
                }
              : undefined
          }
        />
      ))}
      {note}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" className="max-sm:h-10" disabled={disabled || !answers}>
          {t("question.submit")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-sm:h-10"
          disabled={disabled && !onCancel}
          onClick={onCancel ?? (() => onAnswer({ skipped: true }))}
        >
          {t(onCancel ? "common:btn.cancel" : "question.skip")}
        </Button>
      </div>
    </form>
  );
}

/** A question's choices and the person's own words, the last of them: the rows of one list. */
const CHOICE_CLASS =
  "mb-0 has-[>[data-slot=field]]:rounded-none has-[>[data-slot=field]]:border-0 has-[>[data-slot=field]]:border-b has-data-checked:border-border [&>[data-slot=field]]:px-3 [&>[data-slot=field]]:py-2 max-sm:[&>[data-slot=field]]:py-2.5";
const OWN_WORDS_CLASS =
  "min-h-9 rounded-none border-0 bg-transparent focus-visible:ring-inset focus-visible:ring-offset-0 max-sm:min-h-10";

function QuestionField({
  asked: { question, choices, multiple },
  draft,
  disabled,
  onDraft,
  onTake,
}: {
  asked: AskedQuestion;
  draft: Draft;
  disabled: boolean;
  onDraft: (draft: Partial<Draft>) => void;
  /** A click on a choice answers with it. */
  onTake?: (label: string) => void;
}) {
  const { t } = useChatHost();
  const legendId = React.useId();
  const tiles = choices?.map(({ label, help }) => (
    <FieldLabel
      key={label}
      className={CHOICE_CLASS}
      onClick={(event) => {
        // A key on the choice (`detail` 0) only takes it: the arrows go through all of them.
        if (!onTake || disabled || event.detail === 0) return;
        event.preventDefault();
        onTake(label);
      }}
    >
      <Field orientation="horizontal" data-disabled={disabled || undefined}>
        {multiple ? (
          <Checkbox
            checked={draft.choices.includes(label)}
            disabled={disabled}
            onCheckedChange={(checked) =>
              onDraft({
                choices: (choices ?? [])
                  .map((choice) => choice.label)
                  .filter((other) => (other === label ? checked : draft.choices.includes(other))),
              })
            }
          />
        ) : (
          <RadioGroupItem value={label} />
        )}
        <FieldContent className="gap-0.5">
          <FieldTitle className="text-foreground break-words">{label}</FieldTitle>
          {help && <FieldDescription>{help}</FieldDescription>}
        </FieldContent>
      </Field>
    </FieldLabel>
  ));
  return (
    <FieldSet className="min-w-0 gap-0">
      <FieldLegend id={legendId} variant="label" className="break-words">
        {question}
        {multiple && (
          <span className="text-muted-foreground block font-normal">{t("question.several")}</span>
        )}
      </FieldLegend>
      <div className={tiles && "overflow-hidden rounded-md border"}>
        {multiple ? (
          tiles
        ) : tiles ? (
          <RadioGroup
            aria-labelledby={legendId}
            className="gap-0"
            value={draft.choices[0] ?? null}
            disabled={disabled}
            onValueChange={(label) => onDraft({ choices: [String(label)] })}
          >
            {tiles}
          </RadioGroup>
        ) : null}
        <Textarea
          aria-label={tiles && t("question.other")}
          aria-labelledby={tiles ? undefined : legendId}
          placeholder={tiles && t("question.other")}
          rows={tiles ? 1 : 2}
          className={cn("field-sizing-content", tiles ? OWN_WORDS_CLASS : "min-h-16")}
          maxLength={ANSWER_TEXT_MAX_CHARS}
          disabled={disabled}
          value={draft.text}
          onChange={(event) => onDraft({ text: event.target.value })}
        />
      </div>
    </FieldSet>
  );
}
