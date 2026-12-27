// SPDX-License-Identifier: Apache-2.0

import { useContext, useRef, type ComponentProps, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { ArrowUpRight } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { askedQuestions } from "@appstrate/core/question";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { cn } from "@appstrate/ui/cn";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Badge } from "@appstrate/ui/components/badge";
import { isFailedRunStatus, isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { MessageText } from "@appstrate/ui/transcript/message-block";
import type { ToolCallItem, TranscriptItem } from "@appstrate/ui/transcript/rows";
import { RunWork } from "@appstrate/ui/transcript/run-work";
import type { TranscriptSlots } from "@appstrate/ui/transcript/transcript-blocks";
import { TranscriptScrollContext } from "@appstrate/ui/transcript/transcript-scroll";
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
import { useRunThreadLink } from "../../hooks/use-run-page-href";
import { useRun } from "../../hooks/use-runs";
import type { ConversationTurn } from "../../lib/conversation-thread";
import { findRunErrorReason, runErrorText } from "../../lib/run-error";
import { shownRunNumber } from "../../lib/run-title";
import { transcriptOutput } from "../../lib/run-transcript-facts";
import { shownRunStatus } from "../../lib/shown-run-status";
import { threadLineId, threadPartId, threadVersionsId } from "../../lib/thread-scroll";
import { ThreadAnswerSkeleton } from "../loading-skeletons";
import { StructuredOutputBody } from "../run-detail/run-results-view";
import { RunTranscriptScope } from "../run-detail/run-transcript-scope";
import { useExternalToolFacts } from "../run-detail/use-external-tool-facts";
import { RunDuration } from "../run-duration";
import { RunLine } from "../run-line";
import { RunsReadError } from "../runs-read-error";
import { RunStatusBadge } from "../status-badge";
import { TranscriptReadError } from "../transcript-read-error";
import { MessageFiles } from "./message-files";
import { PersonSide } from "./person-side";
import { RunQuestion } from "./run-question";

/** What the page's own run adds to its part. */
export interface CurrentPart {
  /** The entry the address names. */
  focusEntryId: string | null;
  itemActions: (item: TranscriptItem) => ReactNode;
}

/** Goes from the version run `from` opens to the one run `to` opens. */
export type ChooseVersion = (from: string, to: string, step: VersionStep) => void;

/**
 * One run of a thread: its line, what the person gave it, what the agent did and said, what came of
 * it. It is read once it comes near the screen; until then its line, off the exchange's rows, is drawn
 * over skeletons.
 */
export function ThreadPart({
  turn,
  answers,
  first,
  alone,
  current,
  following,
  onChoose,
}: {
  turn: ConversationTurn<MessageRun>;
  /** The run it continues, drawn or not, asked a question. */
  answers: boolean;
  /** It is the first one drawn. */
  first: boolean;
  /** It is the only one drawn: the page says of its run what its line would. */
  alone: boolean;
  /** Set on the page's own run. */
  current: CurrentPart | undefined;
  /** The runs that continue it, shown or not; `undefined` until they are known. */
  following: readonly MessageRun[] | undefined;
  onChoose: ChooseVersion;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const { message: row, gap } = turn;
  const ref = useRef<HTMLElement>(null);
  const scroller = useContext(TranscriptScrollContext)?.element ?? null;
  const near = useNearScreen(ref, scroller, !!current);
  const query = useRun(near ? row.id : undefined, { onceSettled: !current });
  // A list's row may stand in for the run, without what was asked.
  const read = query.isPlaceholderData ? undefined : query.data;
  const run = read ?? row;

  const work = useRunWork({
    runId: row.id,
    spaceId: row.spaceId,
    read: near,
    status: run.status,
    goes: !isTerminalRunStatus(run.status),
    whole: !!current,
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
    closing.step.type === "error" &&
    closing.entryId !== current?.focusEntryId;
  // An answer is said on the person's side.
  const blocks = (saidTwice ? work.blocks.slice(0, -1) : work.blocks).filter(
    (block) => !(block.kind === "client_result" && block.answer),
  );

  // A message is in the run's detail, an answer opens its transcript: drawn once it is known which.
  const given = answers && reading === "loading" && entries.length === 0 ? undefined : read;
  const gaveSome = answers || row.message_field !== null || row.package_ephemeral;
  // Just launched under the one it continues, it has nothing to hold a place for.
  const holdsPlace = first || work.ended;

  const externalTool = useExternalToolFacts(run, {
    turns: following ?? [],
    total: following?.length,
  });

  const counts = read?.file_counts;
  const files = useFiles({
    runId: row.id,
    limit: 100,
    enabled: !!counts && counts.input + counts.output > 0,
  });

  const question = (call?: ToolCallItem) => (
    <RunQuestion
      run={row}
      read={read}
      questions={read?.question?.asked?.questions ?? askedQuestions(call?.arguments)}
    />
  );
  // The agent's words and its settled activities start on the column's edge, as in the chat.
  const slots: TranscriptSlots = {
    text: (item) => <MessageText item={item} />,
    activity: (_block, waitedOn) => (waitedOn ? undefined : { lead: null }),
    question,
  };
  const asksInWork = blocks.some(
    (block) => block.kind === "tool" && block.question && block.state !== "error",
  );
  const asks = run.status === "input_required" && !asksInWork && reading !== "loading";

  return (
    <article
      ref={ref}
      id={threadPartId(row.id)}
      tabIndex={-1}
      aria-current={current && "true"}
      className="flex flex-col gap-1 outline-none"
    >
      {gap && (
        <ThreadRule className="mb-3">
          {t(gap === "deleted" ? "run.thread.gapDeleted" : "run.thread.gapUnreadable")}
        </ThreadRule>
      )}
      {!alone && <PartRunLine run={run} current={!!current} />}
      <UserTurn className="empty:hidden">
        {given ? (
          <PersonSide
            run={given}
            answer={openingAnswer(work.items)}
            files={files}
            saysRefusal={first}
          />
        ) : !read && query.error ? (
          <RunsReadError
            message={t("run.thread.partError")}
            error={query.error}
            retry={() => void query.refetch()}
          />
        ) : (
          holdsPlace && gaveSome && <UserTurnSkeleton width="w-2/5" />
        )}
        {turn.choices.length > 1 && (
          <div id={threadVersionsId(row.id)}>
            <VersionSwitch
              ids={turn.choices.map(({ id }) => id)}
              shown={row.id}
              labels={{
                previous: t("chat:version.previous"),
                next: t("chat:version.next"),
                position: (at, total) => t("chat:version.position", { at, total }),
              }}
              onShow={(id, step) => onChoose(row.id, id, step)}
            />
          </div>
        )}
      </UserTurn>
      <AgentTurn>
        <AgentTurnBody>
          {saidTwice && blocks.length === 0 ? null : (
            <RunWork
              work={{ ...work, blocks }}
              loading={holdsPlace ? <ThreadAnswerSkeleton /> : null}
              failure={(partial) => (
                <TranscriptReadError
                  error={work.reading.error}
                  onRetry={work.reading.retry}
                  retrying={work.reading.retrying}
                  partial={partial}
                  compact
                />
              )}
              externalTool={externalTool}
              slots={slots}
              focusEntryId={current?.focusEntryId}
              itemActions={current?.itemActions}
              around={(content) => (
                <RunTranscriptScope run={run} entries={entries}>
                  {content}
                </RunTranscriptScope>
              )}
            />
          )}
          {asks && question()}
        </AgentTurnBody>
        {read && (
          <div className="mt-3 flex flex-col gap-3 empty:hidden">
            <PartOutput run={read} entries={entries} />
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
            {failure !== null && <PartFailure status={read.status} text={failure} />}
          </div>
        )}
      </AgentTurn>
    </article>
  );
}

/** A rule across the thread, with what it says in its middle. */
function ThreadRule({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <div
      {...props}
      className={cn(
        "text-muted-foreground before:bg-border after:bg-border flex items-center gap-3 text-xs before:h-px before:min-w-4 before:flex-1 after:h-px after:min-w-4 after:flex-1",
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 text-center">
        {children}
      </div>
    </div>
  );
}

/** Where a run starts in the thread, and which: `current` is the page's own. */
function PartRunLine({ run, current }: { run: MessageRun; current: boolean }) {
  const { t } = useTranslation(["agents", "chat"]);
  const thread = useRunThreadLink();
  const href = current ? undefined : thread(run);
  const number = shownRunNumber(run);
  return (
    <ThreadRule
      id={threadLineId(run.id)}
      className={cn(
        "mb-2 tabular-nums",
        current && "before:bg-primary after:bg-primary before:h-0.5 after:h-0.5",
      )}
    >
      {href ? (
        <RunLine
          href={href}
          runNumber={number}
          icon={ArrowUpRight}
          label={number === null ? t("chat:run.openPage") : t("run.breadcrumb", { number })}
        />
      ) : (
        number !== null && <span>{t("run.breadcrumb", { number })}</span>
      )}
      {current && <Badge className="px-1.5 py-0">{t("run.thread.current")}</Badge>}
      <RunStatusBadge status={shownRunStatus(run)} />
      <RunDuration status={run.status} startedAt={run.started_at} duration={run.duration} />
    </ThreadRule>
  );
}

/** The structured output, as the run's Results tab shows it. */
function PartOutput({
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
function PartFailure({ status, text }: { status: string; text: string }) {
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
