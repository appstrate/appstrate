// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { QuestionOutcome } from "@appstrate/core/question";
import type { ExternalToolFacts } from "@appstrate/ui/transcript/external-tool-block";
import type { TranscriptItem } from "@appstrate/ui/transcript/rows";
import { answeredBy } from "../lib/run-answer";
import { useRun } from "./use-runs";

/** The answer a run opens on, off its transcript's `items`. */
export function openingAnswer(items: readonly TranscriptItem[]): QuestionOutcome | undefined {
  for (const item of items) if (item.kind === "client_result" && item.answer) return item.answer;
  return undefined;
}

/**
 * What `run` does not hold of the answer it opens on: the questions, which the run it continues
 * asked, and who gave it. Nothing is read until `answers`: that it opens on one.
 */
export function useGivenAnswerFacts(
  run: EnrichedRun,
  answers: boolean,
): Pick<ExternalToolFacts, "questions" | "note"> & { loading: boolean } {
  const { t } = useTranslation("agents");
  const asking = useRun((answers && run.previous_response_id) || undefined, {
    inSpace: run.spaceId,
    onceSettled: true,
  });
  return {
    questions: asking.data?.question?.asked?.questions,
    note: answeredBy(run, t),
    loading: asking.isLoading || asking.isPlaceholderData,
  };
}
