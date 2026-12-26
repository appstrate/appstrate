// SPDX-License-Identifier: Apache-2.0

/**
 * The form an agent's questions are answered with: their choices, the person's own words, and a way
 * to skip them. Its host holds the drafts, and says what becomes of the reply.
 */

import * as React from "react";
import {
  ANSWER_TEXT_MAX_CHARS,
  type AskedQuestion,
  type QuestionAnswer,
  type QuestionReply,
} from "@appstrate/core/question";
import { cn } from "../cn.ts";
import { Button } from "../components/button.tsx";
import { Checkbox } from "../components/checkbox.tsx";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from "../components/field.tsx";
import { RadioGroup, RadioGroupItem } from "../components/radio-group.tsx";
import { Spinner } from "../components/spinner.tsx";
import { Textarea } from "../components/textarea.tsx";
import { useTranscriptText } from "./transcript-text.ts";

const EMPTY: QuestionAnswer = {};
const says = ({ choices = [], text = "" }: QuestionAnswer) =>
  choices.length > 0 || text.trim() !== "";

/** The answers `drafts` give, one per question; `null` while they say nothing. */
function answersOf(questions: readonly AskedQuestion[], drafts: readonly QuestionAnswer[]) {
  if (!drafts.some(says)) return null;
  return questions.map((_, index): QuestionAnswer => {
    const { choices = [], text = "" } = drafts[index] ?? EMPTY;
    return {
      ...(choices.length > 0 ? { choices } : {}),
      ...(text.trim() ? { text: text.trim() } : {}),
    };
  });
}

export function QuestionForm({
  questions,
  drafts,
  onDrafts,
  onReply,
  onCancel,
  disabled = false,
  pending = false,
  note,
  error,
}: {
  questions: readonly AskedQuestion[];
  /** What is filled in, one per question; empty at first. */
  drafts: readonly QuestionAnswer[];
  onDrafts: (drafts: readonly QuestionAnswer[]) => void;
  onReply: (reply: QuestionReply) => void;
  /** In place of « Passer »: keeps the answer that is being changed. */
  onCancel?: () => void;
  /** Nothing can be answered yet. */
  disabled?: boolean;
  /** The reply is on its way. */
  pending?: boolean;
  /** Above the buttons. */
  note?: React.ReactNode;
  /** Why the last reply was refused; what was filled in stays. */
  error?: React.ReactNode;
}) {
  const { t } = useTranscriptText();
  const locked = disabled || pending;
  const answers = answersOf(questions, drafts);
  const fill = (index: number, draft: QuestionAnswer) =>
    questions.map((_, at) => {
      const held = drafts[at] ?? EMPTY;
      return at === index ? { ...held, ...draft } : held;
    });
  const [only] = questions;
  // A click on the one question's choice answers it, unless words of their own were typed too.
  const oneClick = questions.length === 1 && !only?.multiple && !drafts[0]?.text?.trim();
  // While pending, the button just pressed keeps the focus, which `disabled` would drop: a refusal
  // leaves the person where they were.
  const button = {
    size: "sm",
    className: "aria-disabled:opacity-50 max-sm:h-10",
    "aria-disabled": pending || undefined,
  } as const;
  return (
    <form
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (answers && !locked) onReply({ answers });
      }}
    >
      {questions.map((asked, index) => (
        <QuestionField
          key={index}
          asked={asked}
          draft={drafts[index] ?? EMPTY}
          disabled={locked}
          onDraft={(draft) => onDrafts(fill(index, draft))}
          onTake={
            oneClick
              ? (label) => {
                  onDrafts(fill(index, { choices: [label] }));
                  onReply({ answers: [{ choices: [label] }] });
                }
              : undefined
          }
        />
      ))}
      {note}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" {...button} disabled={disabled || !answers}>
          {t("question.submit")}
        </Button>
        <Button
          type="button"
          variant="outline"
          {...button}
          disabled={disabled && !onCancel}
          onClick={() => {
            if (pending) return;
            if (onCancel) onCancel();
            else onReply({ skipped: true });
          }}
        >
          {t(onCancel ? "common:btn.cancel" : "question.skip")}
        </Button>
        {pending && (
          <p role="status" className="text-muted-foreground flex items-center gap-2">
            <Spinner />
            {t("question.sending")}
          </p>
        )}
      </div>
      <FieldError>{error}</FieldError>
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
  draft: QuestionAnswer;
  disabled: boolean;
  onDraft: (draft: QuestionAnswer) => void;
  /** A click on a choice answers with it. */
  onTake?: (label: string) => void;
}) {
  const { t } = useTranscriptText();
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
            checked={draft.choices?.includes(label) ?? false}
            disabled={disabled}
            onCheckedChange={(checked) =>
              onDraft({
                choices: (choices ?? [])
                  .map((choice) => choice.label)
                  .filter((other) => (other === label ? checked : draft.choices?.includes(other))),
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
            value={draft.choices?.[0] ?? null}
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
          value={draft.text ?? ""}
          onChange={(event) => onDraft({ text: event.target.value })}
        />
      </div>
    </FieldSet>
  );
}
