// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { ListTreeIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { asRecord } from "@appstrate/core/safe-json";
import { ACTIVE_RUN_STATUSES, type EnrichedRun, type RelatedRun } from "@appstrate/shared-types";
import { handsOverCalls } from "@appstrate/ui/transcript/run-call";
import { transcriptItems } from "@appstrate/ui/transcript/rows";
import { InputFold } from "@appstrate/ui/transcript/turn";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useFiles } from "../../hooks/use-files";
import { openingAnswer, useGivenAnswerFacts } from "../../hooks/use-given-answer";
import {
  lineOf,
  transcriptExport,
  transcriptIsWhole,
  type LeftLine,
  type TraceOpening,
} from "../../lib/run-trace";
import { ThreadAnswerSkeleton } from "../loading-skeletons";
import { EmptyState } from "../page-states";
import { TranscriptReadError } from "../transcript-read-error";
import type { OpenFile } from "../side-panel/file-page";
import { PreviousRunLine } from "./previous-run-line";
import { RunInput } from "./run-input";
import { RunTranscriptScope } from "./run-transcript-scope";
import { TraceView, type TraceGroup } from "./trace-view";
import { useExternalToolFacts } from "./use-external-tool-facts";

/** What run `run` was launched with, the run it continues then its input, and all it recorded. */
export function RunTrace({
  run,
  transcript,
  opening: { filter, entryId = null, callId = null },
  left,
  onOpenLine,
  onOpenRun,
  onOpenFile,
}: {
  run: EnrichedRun;
  transcript: TranscriptReading;
  /** Read as it is mounted: mounted anew for another. */
  opening: TraceOpening;
  left: LeftLine;
  onOpenLine: (id: string, among: string[] | undefined) => void;
  /** Opens the run it continues. Default: a link to its page. */
  onOpenRun?: ((run: RelatedRun) => void) | undefined;
  onOpenFile: OpenFile;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const { entries, live, status } = transcript;
  const running = (ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status);
  const handsOver = handsOverCalls(run);
  const groups = useMemo(
    (): TraceGroup[] => [
      { id: run.id, items: transcriptItems(entries, live, { running, handsOver }), running },
    ],
    [run.id, entries, live, running, handsOver],
  );
  const { items } = groups[0]!;

  // Never said to go on: the next run's half of an external call is told in the Journal.
  const externalToolFacts = useExternalToolFacts(run, { turns: [], total: undefined });
  const answerFacts = useGivenAnswerFacts(run, !!openingAnswer(items));
  // The message received holds it too: it stays folded, and a search or a filter finds it there.
  const inputCount = Object.keys(asRecord(run.input)).length;
  const files = useFiles({
    runId: run.id,
    limit: 100,
    enabled: inputCount > 0 && run.file_counts.input > 0,
  });

  return (
    <RunTranscriptScope run={run} entries={entries}>
      <TraceView
        groups={groups}
        opensOn={{ id: run.id, start: running ? "end" : "top" }}
        filter={filter}
        focus={lineOf(items, entryId, callId)}
        left={left}
        unfoldsMessage
        lead={{
          unfolds: inputCount > 0,
          draw: (fold) => (
            <>
              <PreviousRunLine run={run} onOpen={onOpenRun} />
              {inputCount > 0 && (
                <InputFold label={t("run.thread.input", { count: inputCount })} {...fold}>
                  <RunInput run={run} files={files} onOpenFile={onOpenFile} />
                </InputFold>
              )}
            </>
          ),
        }}
        notice={
          status === "error" && (
            <TranscriptReadError
              error={transcript.error}
              retry={transcript.retry}
              retrying={transcript.retrying}
              partial={entries.length > 0}
            />
          )
        }
        empty={
          status === "loading" ? (
            <ThreadAnswerSkeleton />
          ) : (
            status !== "error" && (
              <EmptyState
                message={t(running ? "chat:transcript.run.empty" : "chat:transcript.run.none")}
                icon={ListTreeIcon}
                compact
              />
            )
          )
        }
        exported={transcriptIsWhole(status) ? () => transcriptExport(run.id, entries) : null}
        onOpenLine={onOpenLine}
        externalTool={(item) =>
          item.kind === "client_result" && item.answer ? answerFacts : externalToolFacts(item)
        }
      />
    </RunTranscriptScope>
  );
}
