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
  const asking = useRun((answers && run.previous_response_id) || undefined, run.spaceId);
  return { questions: asking.data?.question?.asked?.questions, note: answeredBy(run, t) };
}

/** The entries read to find a run's opening answer, which is the first of them. */
const OPENING_ENTRIES = 5;

/** The answer run `runId` opened on, and who gave it, for the page of the run that asked. */
export function useAnswerOf({ answered_by_run_id: runId, spaceId }: EnrichedRun) {
  const { t } = useTranslation("agents");
  const answering = useRun(runId ?? undefined, spaceId).data;
  const transcript = $api.useQuery(
    "get",
    "/api/runs/{id}/transcript",
    {
      params: {
        path: { id: runId ?? "" },
        query: { limit: OPENING_ENTRIES },
        header: scopeHeader({ spaceId }),
      },
    },
    { enabled: runId !== null },
  );
  const entries = transcript.data?.data;
  const outcome = useMemo(
    () => entries && openingAnswer(transcriptItems(entries, [], { running: false })),
    [entries],
  );
  const by = answering && answeredBy(answering, t);
  return { answering, outcome, by, loading: transcript.isLoading };
}
