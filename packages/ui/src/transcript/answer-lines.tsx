// SPDX-License-Identifier: Apache-2.0

import type { QuestionAnswer } from "@appstrate/core/question";
import { useTranscriptText } from "./transcript-text.ts";

/** What the person answered to one question: the choices taken, their own words, or neither. */
export function AnswerLines({ answer: { choices, text } }: { answer: QuestionAnswer }) {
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
