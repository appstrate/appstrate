// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { ListTreeIcon, TextCursorInputIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun, RelatedRun } from "@appstrate/shared-types";
import {
  ActivityLabel,
  ActivityLine,
  ActivityOpening,
} from "@appstrate/ui/transcript/activity-line";
import { TranscriptLine } from "@appstrate/ui/transcript/transcript-line";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { openingAnswer, useGivenAnswerFacts } from "../../hooks/use-given-answer";
import { useRunItems } from "../../hooks/use-run-transcript";
import { isInFlight } from "../../lib/run-timeline";
import {
  INPUT_LINE,
  inputCount,
  lineAt,
  lineOf,
  transcriptExport,
  type TraceOpening,
} from "../../lib/run-trace";
import { ThreadAnswerSkeleton } from "../loading-skeletons";
import { EmptyState } from "../page-states";
import { TranscriptReadError } from "../transcript-read-error";
import type { OpenFile } from "../side-panel/file-page";
import { RunLinePage } from "./line-page";
import { PreviousRunLine } from "./previous-run-line";
import { RunTranscriptScope } from "./run-transcript-scope";
import { TraceView, type TraceGroup } from "./trace-view";
import { useExternalToolFacts } from "./use-external-tool-facts";

/** What run `run` was launched with, the run it continues then its input, and all it recorded. */
export function RunTrace({
  run,
  transcript,
  title,
  opening: { filter, entryId = null, action = null },
  over,
  onOpenLine,
  onOpenRun,
  onOpenFile,
}: {
  run: EnrichedRun;
  transcript: TranscriptReading;
  /** The run's own, which places its lines. */
  title: string;
  /** Read as it is mounted: mounted anew for another. */
  opening: TraceOpening;
  /** The line whose page is over it, as {@link lineAt} reads it. */
  over: string | null;
  onOpenLine: (id: string, among: string[] | undefined) => void;
  /** Opens the run it continues. Default: a link to its page. */
  onOpenRun?: ((run: RelatedRun) => void) | undefined;
  onOpenFile: OpenFile;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const { entries, live, status } = transcript;
  const running = isInFlight(run);
  const items = useRunItems(run, entries, live);
  const groups = useMemo(
    (): TraceGroup[] => [{ id: run.id, items, running }],
    [run.id, items, running],
  );

  // Never said to go on: the next run's half of an external call is told in the Journal.
  const externalToolFacts = useExternalToolFacts(run, { turns: [], total: undefined });
  const answerFacts = useGivenAnswerFacts(run, !!openingAnswer(items));
  const count = inputCount(run);
  const openInput = () => onOpenLine(INPUT_LINE, undefined);

  return (
    <RunTranscriptScope run={run} entries={entries} items={items}>
      <TraceView
        groups={groups}
        opensOn={{ id: run.id, start: running ? "end" : "top" }}
        filter={filter}
        focus={lineOf(items, entryId, action)}
        over={over && (lineAt(items, over)?.id ?? over)}
        leadLine={count > 0 ? INPUT_LINE : undefined}
        // The message received holds the input too: a search or a filter finds it there.
        lead={(marked) => (
          <>
            <PreviousRunLine run={run} onOpen={onOpenRun} />
            {count > 0 && (
              <TranscriptLine id={INPUT_LINE} current={marked === INPUT_LINE} onOpen={openInput}>
                <ActivityLine lead={<TextCursorInputIcon aria-hidden />}>
                  <ActivityOpening onOpen={openInput}>
                    <ActivityLabel>{t("run.thread.input", { count })}</ActivityLabel>
                  </ActivityOpening>
                </ActivityLine>
              </TranscriptLine>
            )}
          </>
        )}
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
        exported={status === "ready" ? () => transcriptExport(run.id, entries) : null}
        onOpenLine={(item, among) => onOpenLine(item.id, among)}
        renderLine={(id, among) => (
          <RunLinePage
            nav={null}
            run={run}
            title={title}
            id={id}
            among={among}
            onTurn={(next) => onOpenLine(next, among)}
            onOpenFile={onOpenFile}
          />
        )}
        externalTool={(item) =>
          item.kind === "client_result" && item.answer ? answerFacts : externalToolFacts(item)
        }
      />
    </RunTranscriptScope>
  );
}
