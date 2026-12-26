// SPDX-License-Identifier: Apache-2.0

import type { AskedQuestion, QuestionAnswer } from "@appstrate/core/question";

const says = ({ choices = [], text = "" }: QuestionAnswer) =>
  choices.length > 0 || text.trim() !== "";

/** The answers `drafts` give, one per question; `null` while they say nothing. */
export function answersOf(
  questions: readonly AskedQuestion[],
  drafts: readonly QuestionAnswer[],
): QuestionAnswer[] | null {
  if (!drafts.some(says)) return null;
  return questions.map((_, index): QuestionAnswer => {
    const { choices = [], text = "" } = drafts[index] ?? {};
    return {
      ...(choices.length > 0 ? { choices } : {}),
      ...(text.trim() ? { text: text.trim() } : {}),
    };
  });
}
