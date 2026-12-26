// SPDX-License-Identifier: Apache-2.0

import { useRef } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { ArrowUpRight } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { isFailedRunStatus, isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { MessageText } from "@appstrate/ui/transcript/message-block";
import { RunWork } from "@appstrate/ui/transcript/run-work";
import type { TranscriptSlots } from "@appstrate/ui/transcript/transcript-blocks";
import { AgentTurn, AgentTurnBody, UserTurn } from "@appstrate/ui/transcript/turn";
import { UserTurnSkeleton } from "@appstrate/ui/transcript/turn-skeleton";
import { useRunWork } from "@appstrate/ui/transcript/use-run-work";
import type { VersionStep } from "@appstrate/ui/transcript/version-step";
import { VersionSwitch } from "@appstrate/ui/transcript/version-switch";
import type { components } from "../../api/client";
import { useFiles } from "../../hooks/use-files";
import { openingAnswer } from "../../hooks/use-given-answer";
import { useNearScreen } from "../../hooks/use-near-screen";
import { usePackageDetail } from "../../hooks/use-packages";
import type { MessageRun } from "../../hooks/use-run-conversation";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { useRefreshPublishedFiles } from "../../hooks/use-run-transcript";
import { useRun, useRunsRead } from "../../hooks/use-runs";
import { threadMessageId } from "../../hooks/use-thread-scroll";
import type { ConversationTurn } from "../../lib/conversation-thread";
import { findRunErrorReason, runErrorText } from "../../lib/run-error";
import { shownRunNumber } from "../../lib/run-title";
import { transcriptOutput } from "../../lib/run-transcript-facts";
import { shownRunStatus } from "../../lib/shown-run-status";
import { MessageAnswerSkeleton } from "../loading-skeletons";
import { StructuredOutputBody } from "../run-detail/run-results-view";
import { RunTranscriptScope } from "../run-detail/run-transcript-scope";
import { useExternalToolFacts } from "../run-detail/use-external-tool-facts";
import { RunDuration } from "../run-duration";
import { RunLine } from "../run-line";
import { RunTotalCost } from "../run-total-cost";
import { RunsReadError } from "../runs-read-error";
import { RunStatusBadge } from "../status-badge";
import { MessageFiles } from "./message-files";
import { MessageQuestion } from "./message-question";

/** The agent's words and its settled activities start on the column's edge, as in the chat. */
const SLOTS: TranscriptSlots = {
  text: (item) => <MessageText item={item} />,
  activity: (_block, waitedOn) => (waitedOn ? undefined : { lead: null }),
};

/**
 * One message of a run conversation, which is one run: what was asked, the run's line, what the
 * agent did and answered, what came of it. Its run and its transcript are read once it comes near
 * the screen; until then its line alone is drawn, off the conversation's rows.
 */
export function ConversationMessage({
  turn: { message: row, gap, choices },
  first,
  following,
  onChoose,
}: {
  turn: ConversationTurn<MessageRun>;
  /** The first message shown: what holds for every message is said on it alone. */
  first: boolean;
  /** The ids of the messages that continue this one, whichever branch is shown. */
  following: readonly string[];
  onChoose: (messageId: string, step: VersionStep) => void;
}) {
  const { t } = useTranslation("agents");
  const ref = useRef<HTMLElement>(null);
  const near = useNearScreen(ref);
  const query = useRun(near ? row.id : undefined);
  // A list's row may stand in for the run, without what was asked.
  const read = query.isPlaceholderData ? undefined : query.data;
  const run = read ?? row;

  const over = isTerminalRunStatus(run.status);
  const refreshFiles = useRefreshPublishedFiles(row.id, row.spaceId);
  const work = useRunWork({
    runId: row.id,
    spaceId: row.spaceId,
    read: near,
    status: run.status,
    error: run.error,
    goes: !over,
    onFilesPublished: over ? undefined : refreshFiles,
  });
  const { entries, status: reading } = work.reading;

  // The failure said under the work is what the step closing its transcript records.
  const failure = read ? failureText(read, entries, t) : null;
  const closing = work.blocks[work.blocks.length - 1];
  const saidTwice =
    !!failure &&
    isFailedRunStatus(run.status) &&
    reading === "ready" &&
    closing?.kind === "step" &&
    closing.step.type === "error";
  // The answer the run opens on is said on the person's side.
  const answer = openingAnswer(work.items);
  const blocks = (saidTwice ? work.blocks.slice(0, -1) : work.blocks).filter(
    (block) => !(block.kind === "client_result" && block.answer),
  );

  // Whether a message brings the results of external tools is only on its run.
  const handedOver = work.items.some(
    (item) => item.kind === "tool" && item.client && item.state === "handed_over",
  );
  const turns = useRunsRead(handedOver ? following : []);
  const externalTool = useExternalToolFacts(run, { turns, total: following.length });

  const counts = read?.file_counts;
  const files = useFiles({
    runId: row.id,
    limit: 100,
    enabled: !!counts && counts.input + counts.output > 0,
  });

  return (
    <article ref={ref} id={threadMessageId(row.id)} className="flex flex-col gap-1">
      {gap && (
        <p className="text-muted-foreground before:bg-border after:bg-border mb-3 flex items-center gap-3 text-xs before:h-px before:flex-1 after:h-px after:flex-1">
          {t(gap === "deleted" ? "run.conversation.gapDeleted" : "run.conversation.gapUnreadable")}
        </p>
      )}
      <UserTurn>
        {read ? (
          <MessageQuestion
            run={read}
            answer={answer}
            answerUnread={read.previous_response_id !== null && reading === "loading" && !answer}
            files={files}
            saysRefusal={first}
          />
        ) : query.error ? (
          <RunsReadError
            message={t("run.conversation.messageError")}
            error={query.error}
            retry={() => void query.refetch()}
          />
        ) : (
          <UserTurnSkeleton width="w-2/5" />
        )}
        {choices.length > 1 && (
          <div className="mt-1">
            <VersionSwitch
              ids={choices.map(({ id }) => id)}
              shown={row.id}
              labels={{
                previous: t("run.conversation.previousBranch"),
                next: t("run.conversation.nextBranch"),
                position: (at, total) => t("run.conversation.branchPosition", { at, total }),
              }}
              onShow={onChoose}
            />
          </div>
        )}
      </UserTurn>
      <AgentTurn>
        <MessageRunLine run={run} />
        <AgentTurnBody>
          {!near ? (
            <MessageAnswerSkeleton />
          ) : saidTwice && blocks.length === 0 ? null : (
            <RunWork
              work={{ ...work, blocks }}
              loading={<MessageAnswerSkeleton />}
              externalTool={externalTool}
              slots={SLOTS}
              around={(content) => (
                <RunTranscriptScope run={run} entries={entries}>
                  {content}
                </RunTranscriptScope>
              )}
            />
          )}
        </AgentTurnBody>
        {read && (
          <div className="mt-3 flex flex-col gap-3 empty:hidden">
            <MessageOutput run={read} entries={entries} />
            {read.file_counts.output > 0 && (
              <div className="flex flex-wrap gap-1.5">
                <MessageFiles
                  runId={read.id}
                  direction="output"
                  count={read.file_counts.output}
                  query={files}
                />
              </div>
            )}
            {failure !== null && <MessageFailure status={read.status} text={failure} />}
          </div>
        )}
      </AgentTurn>
    </article>
  );
}

function MessageRunLine({ run }: { run: MessageRun }) {
  const { t } = useTranslation(["agents", "chat"]);
  const href = useRunPageHref(run);
  const number = shownRunNumber(run);
  return (
    <div className="text-muted-foreground mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
      <RunStatusBadge status={shownRunStatus(run)} />
      {(href || number !== null) && (
        <RunLine
          href={href}
          runNumber={number}
          icon={ArrowUpRight}
          label={number === null ? t("chat:run.openPage") : t("run.breadcrumb", { number })}
        />
      )}
      <RunDuration status={run.status} startedAt={run.started_at} duration={run.duration} />
      {!!run.tool_call_count && (
        <span>{t("chat:transcript.run.tools", { count: run.tool_call_count })}</span>
      )}
      {isTerminalRunStatus(run.status) && <RunTotalCost run={run} />}
    </div>
  );
}

/** The structured output, as the run's Results tab shows it. */
function MessageOutput({
  run,
  entries,
}: {
  run: EnrichedRun;
  entries: readonly PublicTranscriptEntry[];
}) {
  const result = run.result as components["schemas"]["Run"]["result"];
  const output =
    transcriptOutput(entries) ?? (result?.output as Record<string, unknown> | null | undefined);
  const shown = !!output && Object.keys(output).length > 0;
  const inline = run.package_ephemeral;
  const { data: agent } = usePackageDetail(
    "agent",
    shown && !inline ? (run.packageId ?? undefined) : undefined,
  );
  if (!shown) return null;
  const schema = inline
    ? (run.inline_manifest?.output as { schema?: unknown } | undefined)?.schema
    : agent?.output?.schema;
  return <StructuredOutputBody output={output} schema={schema} />;
}

/** Why the run did not answer; `null` when it did, or may still. */
function failureText(
  run: EnrichedRun,
  entries: readonly PublicTranscriptEntry[],
  t: TFunction,
): string | null {
  if (!isFailedRunStatus(run.status) && run.status !== "cancelled") return null;
  return runErrorText(run, t, findRunErrorReason(entries));
}

/** {@link failureText}, where the run's answer would be. */
function MessageFailure({ status, text }: { status: string; text: string }) {
  const { t } = useTranslation("common");
  const failed = isFailedRunStatus(status);
  return (
    // Part of what is read, not news: several may be on the page as it opens.
    <Alert role="note" size="sm" variant={failed ? "destructive" : "default"}>
      <AlertTitle className="first-letter:uppercase">
        {failed ? t(`status.${status}`) : text}
      </AlertTitle>
      {failed && text && (
        <AlertDescription className="whitespace-pre-wrap">{text}</AlertDescription>
      )}
    </Alert>
  );
}
