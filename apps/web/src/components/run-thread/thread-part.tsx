// SPDX-License-Identifier: Apache-2.0

import { useContext, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { ArrowUpRight } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { askedQuestions } from "@appstrate/core/question";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { cn } from "@appstrate/ui/cn";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { isFailedRunStatus, isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { MessageText } from "@appstrate/ui/transcript/message-block";
import {
  stepInHand,
  toolCallText,
  type MessageItem,
  type ToolCallItem,
  type TranscriptItem,
} from "@appstrate/ui/transcript/rows";
import { RunWork } from "@appstrate/ui/transcript/run-work";
import { ToolCallLine } from "@appstrate/ui/transcript/tool-call-line";
import type { TranscriptSlots } from "@appstrate/ui/transcript/transcript-blocks";
import { TranscriptScrollContext } from "@appstrate/ui/transcript/transcript-scroll";
import { useTranscriptText } from "@appstrate/ui/transcript/transcript-text";
import { AgentTurn, AgentTurnBody, UserTurn } from "@appstrate/ui/transcript/turn";
import {
  ACTION_BAR_CLASS,
  TurnFooter,
  TurnModel,
  WorkingStatus,
} from "@appstrate/ui/transcript/turn-footer";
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
import { usePermissions } from "../../hooks/use-permissions";
import { useRunThreadLink, useTraceLink } from "../../hooks/use-run-page-href";
import { useRun } from "../../hooks/use-runs";
import type { ConversationTurn } from "../../lib/conversation-thread";
import { findRunErrorReason, runErrorText } from "../../lib/run-error";
import { shownRunNumber } from "../../lib/run-title";
import { transcriptOutput } from "../../lib/run-transcript-facts";
import { shownRunStatus } from "../../lib/shown-run-status";
import { threadLineId, threadPartId, threadVersionsId } from "../../lib/thread-scroll";
import { DetailSheet } from "../detail-sheet";
import { ThreadAnswerSkeleton } from "../loading-skeletons";
import { RunActionDetail } from "../run-detail/run-action-detail";
import { RunInputFacts } from "../run-detail/run-input-facts";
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
import { ThreadRule } from "./thread-rule";

/** Goes from the version run `from` opens to the one run `to` opens. */
export type ChooseVersion = (from: string, to: string, step: VersionStep) => void;

/** What a part's panel shows in place of an action, by its item id: the run's input. */
const INPUT = "input";

/**
 * One run of a thread: its line, what the person gave it, what the agent did and said, what came of
 * it, then the row under the reply. It is read once it comes near the screen; until then its line,
 * off the exchange's rows, is drawn over skeletons. The page's own is drawn as any other.
 */
export function ThreadPart({
  turn,
  answers,
  first,
  current,
  following,
  onChoose,
}: {
  turn: ConversationTurn<MessageRun>;
  /** The run it continues, drawn or not, asked a question. */
  answers: boolean;
  /** It is the first one drawn. */
  first: boolean;
  /** It is the page's own: marked, and read live. */
  current: boolean;
  /** The runs that continue it, shown or not; `undefined` until they are known. */
  following: readonly MessageRun[] | undefined;
  onChoose: ChooseVersion;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const words = useTranscriptText();
  const { message: row, gap } = turn;
  const ref = useRef<HTMLElement>(null);
  const scroller = useContext(TranscriptScrollContext)?.element ?? null;
  const near = useNearScreen(ref, scroller, current);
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
  // An answer is said on the person's side.
  const blocks = (saidTwice ? work.blocks.slice(0, -1) : work.blocks).filter(
    (block) => !(block.kind === "client_result" && block.answer),
  );

  // A message is in the run's detail, an answer opens its transcript: drawn once it is known which.
  const given = answers && reading === "loading" && entries.length === 0 ? undefined : read;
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
  const [opened, setOpened] = useState<string | null>(null);
  const slots: TranscriptSlots = {
    text: (item) => <MessageText item={item} />,
    toolLine: (props) => <ToolCallLine {...props} onOpen={() => setOpened(props.item.id)} />,
    question,
  };
  const asksInWork = blocks.some(
    (block) => block.kind === "tool" && block.question && block.state !== "error",
  );
  const asks = run.status === "input_required" && !asksInWork && reading !== "loading";
  // Its failure under it, or its row, says what a run without a line is at.
  const saidElsewhere =
    blocks.length === 0 && (saidTwice || (work.inFlight && reading === "ready"));

  return (
    <article
      ref={ref}
      id={threadPartId(row.id)}
      tabIndex={-1}
      aria-current={current || undefined}
      className="flex flex-col gap-1 outline-none"
    >
      {gap && (
        <ThreadRule className="mb-3">
          {t(gap === "deleted" ? "run.thread.gapDeleted" : "run.thread.gapUnreadable")}
        </ThreadRule>
      )}
      <PartRunLine run={run} current={current} />
      <UserTurn className="empty:hidden">
        {given ? (
          <PersonSide
            run={given}
            answer={openingAnswer(work.items)}
            files={files}
            saysRefusal={first}
            onOpenInput={() => setOpened(INPUT)}
          />
        ) : !read && query.error ? (
          <RunsReadError
            message={t("run.thread.partError")}
            error={query.error}
            retry={() => void query.refetch()}
          />
        ) : (
          holdsPlace && <UserTurnSkeleton width="w-2/5" />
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
          {saidElsewhere ? null : (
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
        <TurnFooter>
          {work.inFlight ? (
            <WorkingStatus
              startedAt={run.started_at ?? undefined}
              step={stepInHand(work.blocks, words.t)}
            />
          ) : (
            read && <PartSignature run={read} items={work.items} />
          )}
        </TurnFooter>
      </AgentTurn>
      <PartPanel
        run={row}
        action={work.items.find(
          (item): item is ToolCallItem => item.kind === "tool" && item.id === opened,
        )}
        input={opened === INPUT ? read : undefined}
        files={files}
        onClose={() => setOpened(null)}
      />
    </article>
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
      {current && (
        <Badge className="bg-primary/10 text-primary hover:bg-primary/10 px-1.5 py-0">
          {t("run.thread.current")}
        </Badge>
      )}
      <RunStatusBadge status={shownRunStatus(run)} />
      <RunDuration status={run.status} startedAt={run.started_at} duration={run.duration} />
    </ThreadRule>
  );
}

const messageText = (item: MessageItem) =>
  item.parts.map((part) => (part.type === "text" ? part.content : "")).join("");

/** The model that answered, and a copy of what the agent said. */
function PartSignature({ run, items }: { run: EnrichedRun; items: readonly TranscriptItem[] }) {
  const { t } = useTranslation("chat");
  const { model_label: model, model_connection_label: connection } = run;
  const said = items
    .flatMap((item) => (item.kind === "message" ? [messageText(item)] : []))
    .join("\n\n");
  const sentence = [
    t(isFailedRunStatus(run.status) ? "model.failedWith" : "model.answeredBy", { model }),
    ...(connection ? [t("model.servedBy", { connection })] : []),
  ].join(" · ");
  return (
    <>
      {model && <TurnModel model={model} connection={connection} sentence={sentence} />}
      {said && (
        <div className={ACTION_BAR_CLASS}>
          <CopyButton value={said} />
        </div>
      )}
    </>
  );
}

/** What a line of run `run` opened, beside the thread: one of its actions, or its input. */
function PartPanel({
  run,
  action,
  input,
  files,
  onClose,
}: {
  run: MessageRun;
  action: ToolCallItem | undefined;
  /** The run's detail, when its input is what is open. */
  input: EnrichedRun | undefined;
  files: ReturnType<typeof useFiles>;
  onClose: () => void;
}) {
  const { t } = useTranslation("agents");
  const words = useTranscriptText();
  const { can } = usePermissions();
  const trace = useTraceLink();
  const href = action && trace(run, action);
  return (
    <DetailSheet
      open={!!action || !!input}
      onClose={onClose}
      title={action ? toolCallText(action, words.t).label : t("run.infoInput")}
      actions={
        href && (
          <Button variant="outline" size="sm" render={<Link to={href} />}>
            <ArrowUpRight />
            {t("run.viewInTrace")}
          </Button>
        )
      }
    >
      {action && <RunActionDetail run={run} action={action} />}
      {input && (
        <RunInputFacts
          run={input}
          files={files.data?.data ?? []}
          hasMore={files.data?.hasMore ?? false}
          isLoading={files.isLoading}
          error={files.error}
          filesDenied={!can("files:read")}
          canReadAgent={can("agents:read")}
          results={[]}
          resultsLoading={false}
        />
      )}
    </DetailSheet>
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
