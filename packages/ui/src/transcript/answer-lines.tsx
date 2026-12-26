// SPDX-License-Identifier: Apache-2.0

import type { AskedQuestion, QuestionAnswer, QuestionOutcome } from "@appstrate/core/question";
import { useTranscriptText } from "./transcript-text.ts";

/** What the person answered to one question: the choices taken, their own words, or neither. */
function AnswerLines({ answer: { choices, text } }: { answer: QuestionAnswer }) {
  const { t } = useTranscriptText();
  if (!choices?.length && !text) {
    return <p className="text-muted-foreground italic">{t("question.noAnswer")}</p>;
  }
  return (
    <div className="flex flex-col gap-1 font-medium break-words">
      {!!choices?.length && <p>{choices.join(", ")}</p>}
      {text && <p className="whitespace-pre-wrap">{text}</p>}
    </div>
  );
}

/** The questions with what was answered to each, or the choices nobody took. */
export function QuestionAnswers({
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

/**
 * What was answered to an agent, for whoever reads it: the questions when they are known, and the
 * reply. Without them, several answers are numbered as they were.
 */
export function GivenAnswer({
  questions,
  outcome,
}: {
  questions?: readonly AskedQuestion[] | undefined;
  outcome: QuestionOutcome;
}) {
  const { t } = useTranscriptText();
  if (!("answers" in outcome)) {
    const skipped = "skipped" in outcome;
    return (
      <div className="flex min-w-0 flex-col gap-2">
        {questions?.map(({ question }, index) => (
          <p key={index} className="text-muted-foreground break-words">
            {question}
          </p>
        ))}
        <p>{t(skipped ? "transcript.question.skipped" : "transcript.question.inMessage")}</p>
      </div>
    );
  }
  if (questions?.length) return <QuestionAnswers questions={questions} outcome={outcome} />;
  const { answers } = outcome;
  if (answers.length === 1) return <AnswerLines answer={answers[0]!} />;
  return (
    <ol className="flex list-decimal flex-col gap-2 pl-5">
      {answers.map((answer, index) => (
        <li key={index}>
          <AnswerLines answer={answer} />
        </li>
      ))}
    </ol>
  );
}
