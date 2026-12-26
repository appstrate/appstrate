// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { QuestionOutcome } from "@appstrate/core/question";
import type { ExternalToolFacts } from "@appstrate/ui/transcript/external-tool-block";
import { transcriptItems, type TranscriptItem } from "@appstrate/ui/transcript/rows";
import { $api } from "../api/client";
import { answeredBy } from "../lib/run-answer";
import { scopeHeader } from "../lib/scoping-headers";
import type { MessageRun } from "./use-run-conversation";
import { useRunTranscriptIn } from "./use-run-transcript";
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
): Pick<ExternalToolFacts, "questions" | "note"> {
  const { t } = useTranslation("agents");
  const asking = useRun((answers && run.previous_response_id) || undefined, {
    inSpace: run.spaceId,
  });
  return { questions: asking.data?.question?.asked?.questions, note: answeredBy(run, t) };
}

/** The entries read to find a run's opening answer, which is the first of them. */
const OPENING_ENTRIES = 5;

/**
 * What the question of `run` was answered, and who gave it, off the run that opens on it: `next`, whose
 * transcript is read as it is drawn, else the one the run names, whose first entries say it. `sent`:
 * the answer given from here, for which nothing is read.
 */
export function useAnswerOf(
  run: EnrichedRun,
  next: MessageRun | undefined,
  sent: QuestionOutcome | undefined,
) {
  const { t } = useTranslation("agents");
  const runId = next?.id ?? run.answered_by_run_id;
  const { spaceId } = run;
  const answering = useRun(runId ?? undefined, { inSpace: spaceId }).data;
  const drawn = useRunTranscriptIn(next);
  const opening = $api.useQuery(
    "get",
    "/api/runs/{id}/transcript",
    {
      params: {
        path: { id: runId ?? "" },
        query: { limit: OPENING_ENTRIES },
        header: scopeHeader({ spaceId }),
      },
    },
    { enabled: !next && !sent && runId !== null },
  );
  const entries = next ? drawn.entries : opening.data?.data;
  const outcome = useMemo(
    () => entries && openingAnswer(transcriptItems(entries, [], { running: false })),
    [entries],
  );
  // By a run its reader is not told of: only the chat answers the assistant.
  const untold = run.answered && !runId && !sent;
  return {
    outcome: outcome ?? sent,
    by: untold
      ? t(run.of_assistant ? "run.answer.inChat" : "run.answer.unreadable")
      : answering && answeredBy(answering, t),
    loading: next ? drawn.status === "loading" : opening.isLoading,
  };
}
