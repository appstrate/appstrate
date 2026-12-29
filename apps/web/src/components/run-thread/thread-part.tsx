// SPDX-License-Identifier: Apache-2.0

import { useContext, useRef, useState, type MouseEvent } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { EnrichedRun } from "@appstrate/shared-types";
import { askedQuestions } from "@appstrate/core/question";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { cn } from "@appstrate/ui/cn";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { isFailedRunStatus, isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { MessageText } from "@appstrate/ui/transcript/message-block";
import {
  type MessageItem,
  type ToolCallItem,
  type TranscriptItem,
} from "@appstrate/ui/transcript/rows";
import { RunWork } from "@appstrate/ui/transcript/run-work";
import { ToolCallLine } from "@appstrate/ui/transcript/tool-call-line";
import type { TranscriptSlots } from "@appstrate/ui/transcript/transcript-blocks";
import { TranscriptScrollContext } from "@appstrate/ui/transcript/transcript-scroll";
import { AgentTurn, AgentTurnBody, UserTurn } from "@appstrate/ui/transcript/turn";
import {
  ACTION_BAR_CLASS,
  TraceButton,
  TurnFooter,
  TurnModel,
  WorkingStatus,
} from "@appstrate/ui/transcript/turn-footer";
import { TurnLoader } from "@appstrate/ui/transcript/turn-loader";
import { UserTurnSkeleton } from "@appstrate/ui/transcript/turn-skeleton";
import { useRunWork } from "@appstrate/ui/transcript/use-run-work";
import type { VersionStep } from "@appstrate/ui/transcript/version-step";
import { VersionSwitch } from "@appstrate/ui/transcript/version-switch";
import { useFiles } from "../../hooks/use-files";
import { openingAnswer } from "../../hooks/use-given-answer";
import { useNearScreen } from "../../hooks/use-near-screen";
import type { MessageRun } from "../../hooks/use-run-conversation";
import { useRun } from "../../hooks/use-runs";
import type { ConversationTurn } from "../../lib/conversation-thread";
import { isModifiedPress } from "@appstrate/ui/row-click";
import { findRunErrorReason, runErrorText } from "../../lib/run-error";
import type { RunPanelPage, RunPanelTab } from "../../lib/run-panel";
import { shownRunNumber } from "../../lib/run-title";
import { shownRunStatus } from "../../lib/shown-run-status";
import { threadLineId, threadPartId, threadVersionsId } from "../../lib/thread-scroll";
import { ThreadAnswerSkeleton } from "../loading-skeletons";
import { RunTranscriptScope } from "../run-detail/run-transcript-scope";
import { useExternalToolFacts } from "../run-detail/use-external-tool-facts";
import { RunDuration } from "../run-duration";
import { RunsReadError } from "../runs-read-error";
import type { OpenFile } from "../side-panel/file-page";
import { RunStatusBadge } from "../status-badge";
import { TranscriptReadError } from "../transcript-read-error";
import { CallCard } from "./call-cards";
import { KnownAgentIcon } from "./known-agent-icon";
import { MessageFiles } from "./message-files";
import { PersonSide } from "./person-side";
import { RunQuestion } from "./run-question";
import { SubRunBlock, SubRunFilesRefusal } from "./sub-run";
import { ThreadLine } from "./thread-line";
import { ThreadRule } from "./thread-rule";

/**
 * The tint of the run selected: drawn behind it and past the column, so that nothing moves. In the
 * light theme its greys and its blue are darker, for 4.5:1 on it.
 */
const SELECTED_CLASS =
  "not-dark:*:[--muted-foreground:oklch(0.51_0.023_264.4)] not-dark:*:[--primary:oklch(0.49_0.202_262)] before:bg-primary/8 before:absolute before:-inset-x-2.5 before:-inset-y-3 before:-z-10 before:rounded-[14px] sm:before:-inset-x-4";

/** Goes from the version run `from` opens to the one run `to` opens. */
export type ChooseVersion = (from: string, to: string, step: VersionStep) => void;

/** The page's side panel, for one part of the thread. */
export interface PartPanel {
  /** The run's page on the tab the panel shows; none when it does not open, or when none is selected. */
  href: string | undefined;
  /** The same, on its Trace. */
  traceHref: string | undefined;
  /** Opens its Trace there, where its page is not what is opened. */
  onOpenTrace: (() => void) | undefined;
  /** One of those links opens it here. */
  onPick: () => void;
  /** What the panel shows of this run: a tab, and a page over it. */
  tab: RunPanelTab | null;
  page: RunPanelPage | null;
  /** Opens a page of the run there, which selects it; absent when its page does not open. */
  onOpen: ((page: RunPanelPage) => void) | undefined;
  /** Opens the run's Results there, which selects it; absent when its page does not open. */
  onOpenResults: (() => void) | undefined;
}

/**
 * One run of a thread: its line, what the person gave it, what the agent
 * did and said, what came of it, then the row under the reply. It is read once it comes near the screen;
 * until then its line, off the exchange's rows, is drawn over skeletons. The one selected is drawn as
 * any other.
 */
export function ThreadPart({
  turn,
  answers,
  first,
  current,
  lined,
  panel,
  last,
  saysRefusal,
  onWithheld,
  following,
  onChoose,
}: {
  turn: ConversationTurn<MessageRun>;
  /** The run it continues asked a question. */
  answers: boolean;
  /** It opens the thread. */
  first: boolean;
  /** It is the one selected: marked, and read live. */
  current: boolean;
  /**
   * It has its line. Not alone of its exchange on its own page, whose header and panel say all of it,
   * nor in the chat, which reads as one conversation.
   */
  lined: boolean;
  panel: PartPanel;
  /** It ends the branch: read live too, for the message box. */
  last: boolean;
  /** As `PersonSide` takes them. */
  saysRefusal: boolean;
  onWithheld: (runId: string, withheld: boolean) => void;
  /** The runs that continue it, on every branch; `undefined` until they are known. */
  following: readonly MessageRun[] | undefined;
  onChoose: ChooseVersion;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const { message: row, gap } = turn;
  const ref = useRef<HTMLElement>(null);
  const scroller = useContext(TranscriptScrollContext)?.element ?? null;
  // What the thread opens on is read at once.
  const near = useNearScreen(ref, scroller, current || (last && !lined));
  const query = useRun(near ? row.id : undefined, { onceSettled: !current && !last });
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
  // What stands under the work waits for it, and stays while it is read again.
  const [told, setTold] = useState(false);
  if (reading !== "loading" && !told) setTold(true);
  const outcome = told ? read : undefined;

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

  const ofChat = row.message_session_id !== null;
  // Until its loop opens: the sandbox starts, the tools connect. Unread, its status tells. A chat
  // message's run has none of it, and records no such step.
  const starting =
    !ofChat &&
    (reading === "ready"
      ? !entries.some((entry) => entry.kind === "step" && entry.type === "runtime_ready")
      : run.status === "pending");

  // A message is in the run's detail, an answer and a message of the chat open its transcript: drawn
  // once it is known which.
  const opens = answers || ofChat;
  const given = opens && reading === "loading" && entries.length === 0 ? undefined : read;
  const sent = ofChat
    ? entries.find((entry) => entry.kind === "message" && entry.role === "user")?.parts
    : undefined;
  // Just launched under the one it continues, it has nothing to hold a place for.
  const holdsPlace = first || work.ended;
  // Its agent names no field for words: nothing is to come on the person's side.
  const wordless = row.message_field === null && !row.package_ephemeral && !opens;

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
  const { onOpen, page } = panel;
  const openAction = onOpen && ((id: string) => onOpen({ kind: "line", id }));
  const openFile: OpenFile | undefined = onOpen && ((file) => onOpen({ kind: "file", file }));
  const slots: TranscriptSlots = {
    text: (item) => <MessageText item={item} />,
    toolLine: (props) => (
      <ToolCallLine
        {...props}
        onOpen={openAction && (() => openAction(props.item.id))}
        current={page?.kind === "line" && page.id === props.item.id}
      />
    ),
    question,
    run: (props) => <SubRunBlock props={props} onOpenFile={openFile} />,
    breakout: (item) => <CallCard item={item} spaceId={row.spaceId} />,
    onOpenOutput: panel.onOpenResults,
  };
  const asksInWork = blocks.some((block) => block.kind === "tool" && block.question);
  const asks = run.status === "input_required" && !asksInWork && told;
  // Its failure under it, or its row, says what a run without a line is at.
  const saidElsewhere =
    blocks.length === 0 && (saidTwice || (work.inFlight && reading === "ready"));

  return (
    <article
      ref={ref}
      id={threadPartId(row.id)}
      tabIndex={-1}
      aria-current={current || undefined}
      className={cn(
        "relative isolate flex flex-col gap-1 outline-none",
        current && lined && SELECTED_CLASS,
      )}
    >
      {gap && (
        <ThreadRule className="mb-3">
          {t(gap === "deleted" ? "run.thread.gapDeleted" : "run.thread.gapUnreadable")}
        </ThreadRule>
      )}
      {lined && <PartRunLine run={run} current={current} panel={panel} />}
      <UserTurn className="empty:hidden">
        {given ? (
          <PersonSide
            run={given}
            sent={sent}
            answer={openingAnswer(work.items)}
            files={files}
            saysRefusal={saysRefusal}
            onWithheld={onWithheld}
            onOpenFile={openFile}
          />
        ) : !read && query.error ? (
          <RunsReadError
            message={t("run.thread.partError")}
            error={query.error}
            retry={() => void query.refetch()}
          />
        ) : (
          holdsPlace && !wordless && <UserTurnSkeleton width="w-2/5" />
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
                  retry={work.reading.retry}
                  retrying={work.reading.retrying}
                  partial={partial}
                  compact
                />
              )}
              loader={<TurnLoader startedAt={run.started_at ?? undefined} />}
              externalTool={externalTool}
              slots={slots}
              agentGlyph={KnownAgentIcon}
              around={(content) => (
                <RunTranscriptScope run={run} entries={entries} items={work.items}>
                  {content}
                  <SubRunFilesRefusal
                    runId={row.id}
                    saidFor={counts && counts.output > 0 ? row.spaceId : undefined}
                  />
                </RunTranscriptScope>
              )}
            />
          )}
          {asks && question()}
        </AgentTurnBody>
        {outcome && (
          <div className="mt-3 flex flex-col gap-3 empty:hidden">
            {outcome.file_counts.output > 0 && (
              <div className="flex flex-wrap gap-1.5">
                <MessageFiles
                  runId={outcome.id}
                  direction="output"
                  count={outcome.file_counts.output}
                  query={files}
                  onOpen={openFile}
                />
              </div>
            )}
            {failure !== null && <PartFailure status={outcome.status} text={failure} />}
          </div>
        )}
        <TurnFooter>
          {work.inFlight ? (
            <WorkingStatus
              startedAt={run.started_at ?? undefined}
              blocks={blocks}
              starting={starting}
            />
          ) : (
            outcome && <PartSignature run={outcome} items={work.items} panel={panel} />
          )}
        </TurnFooter>
      </AgentTurn>
    </article>
  );
}

/** What a link to a run's page carries, its name's as its Trace's. */
const pageLink = (run: MessageRun, { onPick }: PartPanel) => ({
  state: { runNumber: shownRunNumber(run) },
  onClick: (event: MouseEvent) => {
    if (!isModifiedPress(event)) onPick();
  },
});

/** Where a run starts in the thread, and which: what it is at. The one selected (`current`) leads nowhere. */
function PartRunLine({
  run,
  current,
  panel,
}: {
  run: MessageRun;
  current: boolean;
  panel: PartPanel;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const number = shownRunNumber(run);
  const name = number === null ? t("chat:run.openPage") : t("run.breadcrumb", { number });
  return (
    <ThreadLine id={threadLineId(run.id)}>
      {!current && panel.href ? (
        <Link
          {...pageLink(run, panel)}
          to={panel.href}
          className="text-foreground ring-offset-background focus-visible:ring-ring rounded-sm text-sm font-semibold hover:underline focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none"
        >
          {name}
        </Link>
      ) : (
        number !== null && (
          <span
            className={cn("text-sm font-semibold", current ? "text-primary" : "text-foreground")}
          >
            {name}
          </span>
        )
      )}
      <RunStatusBadge status={shownRunStatus(run)} />
      <RunDuration status={run.status} startedAt={run.started_at} duration={run.duration} />
    </ThreadLine>
  );
}

const messageText = (item: MessageItem) =>
  item.parts.map((part) => (part.type === "text" ? part.content : "")).join("");

/** The model that answered, a copy of what the agent said, and the way to the run's Trace. */
function PartSignature({
  run,
  items,
  panel,
}: {
  run: EnrichedRun;
  items: readonly TranscriptItem[];
  panel: PartPanel;
}) {
  const { t } = useTranslation(["chat", "agents"]);
  const { traceHref, onOpenTrace, tab, page } = panel;
  const number = shownRunNumber(run);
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
      <div className={ACTION_BAR_CLASS}>
        {said && <CopyButton value={said} />}
        {(traceHref || onOpenTrace) && (
          <TraceButton
            current={tab === "trace" && (!page || page.kind === "line")}
            aria-label={
              number === null
                ? undefined
                : `${t("context.tabs.trace")} · ${t("agents:run.breadcrumb", { number })}`
            }
            onClick={onOpenTrace}
            render={traceHref ? <Link {...pageLink(run, panel)} to={traceHref} /> : undefined}
          />
        )}
      </div>
    </>
  );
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
