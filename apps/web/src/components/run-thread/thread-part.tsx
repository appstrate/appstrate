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
import { isFailedRunStatus, isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { MessageText } from "@appstrate/ui/transcript/message-block";
import { writtenText, type ToolCallItem, type TranscriptItem } from "@appstrate/ui/transcript/rows";
import { RunWork } from "@appstrate/ui/transcript/run-work";
import { ToolCallLine } from "@appstrate/ui/transcript/tool-call-line";
import {
  TranscriptFilesContext,
  transcriptFilesOf,
} from "@appstrate/ui/transcript/transcript-files";
import type { TranscriptSlots } from "@appstrate/ui/transcript/transcript-blocks";
import { TranscriptScrollContext } from "@appstrate/ui/transcript/transcript-scroll";
import { AgentTurn, AgentTurnBody, UserTurn } from "@appstrate/ui/transcript/turn";
import {
  TurnFooter,
  TurnSignature,
  UserTurnFooter,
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
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import type { MessageRun } from "../../hooks/use-run-exchange";
import { useRun } from "../../hooks/use-runs";
import type { ConversationTurn } from "../../lib/conversation-thread";
import { isModifiedPress } from "@appstrate/ui/row-click";
import { findRunErrorReason, runErrorText } from "../../lib/run-error";
import type { RunPanelPage, RunPanelTab } from "../../lib/run-panel";
import { runOpeningText } from "../../lib/run-said";
import { shownRunNumber } from "../../lib/run-title";
import { shownRunStatus } from "../../lib/shown-run-status";
import { threadPartId, threadVersionsId } from "../../lib/thread-scroll";
import { ThreadAnswerSkeleton } from "../loading-skeletons";
import { RunTranscriptScope } from "../run-detail/run-transcript-scope";
import { useExternalToolFacts } from "../run-detail/use-external-tool-facts";
import { RunDuration } from "../run-duration";
import { RunsReadError } from "../runs-read-error";
import type { OpenFile } from "../side-panel/file-page";
import { RunStatusMark } from "../status-badge";
import { TranscriptReadError } from "../transcript-read-error";
import { CallCard } from "./call-cards";
import { KnownAgentIcon } from "./known-agent-icon";
import { MessageFiles } from "./message-files";
import { MessageRerun } from "./message-rerun";
import { PersonSide } from "./person-side";
import { ReportedHistory } from "./reported-history";
import { RunQuestion } from "./run-question";
import { SubRunBlock, SubRunFilesRefusal } from "./sub-run";
import { ThreadConversationContext } from "./thread-drafts";
import { ThreadRule } from "./thread-rule";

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
 * One run of a thread: what the person gave it, what the agent did and said, what came of it, then the
 * row under the reply. It is read once it comes near the screen; until then it is skeletons, and which
 * run it is, off the exchange's rows. The one selected is drawn as any other.
 */
export function ThreadPart({
  turn,
  answers,
  first,
  current,
  numbered,
  wordless,
  panel,
  last,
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
  /** It says which run it is: not in the chat, which reads as one conversation. */
  numbered: boolean;
  /** Nothing was said to launch it, as far as its row tells (`takesWords`). */
  wordless: boolean;
  panel: PartPanel;
  /** It ends the branch: read live too, for the message box. */
  last: boolean;
  /** The runs that continue it, on every branch; `undefined` until they are known. */
  following: readonly MessageRun[] | undefined;
  /** Absent where a message has no version. */
  onChoose: ChooseVersion | undefined;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const { message: row, gap } = turn;
  const ref = useRef<HTMLElement>(null);
  const scroller = useContext(TranscriptScrollContext)?.element ?? null;
  // What the thread opens on is read at once.
  const near = useNearScreen(ref, scroller, current || (last && !numbered));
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
  const opening = entries.find((entry) => entry.kind === "message" && entry.role === "user");
  const sent = ofChat ? opening?.parts : undefined;
  const answer = openingAnswer(work.items);
  const words = given && runOpeningText(given, sent, answer);
  const resumed = !!sent?.some(({ type }) => type === "integration_resumed");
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

  // The server goes on from no such run, whatever its agent: its transcript opens on nothing given.
  const neverStarted = work.reading.complete && !opening;
  const inStoredChat = useContext(ThreadConversationContext)?.stored;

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
  const readsFiles = useRowSpaceGrants()(row.spaceId, "files:read");
  const named = openFile && readsFiles ? transcriptFilesOf(files.data?.data ?? [], openFile) : null;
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
  // Its failure under it, or its row, says what a run that wrote nothing is at.
  const saidElsewhere =
    blocks.length === 0 && (saidTwice || (work.inFlight && reading === "ready"));

  const number = numbered ? shownRunNumber(row) : null;
  const name = number === null ? undefined : t("run.breadcrumb", { number });
  const versions = onChoose && turn.choices.length > 1 && (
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
  );

  return (
    <article
      ref={ref}
      id={threadPartId(row.id)}
      tabIndex={-1}
      aria-current={current || undefined}
      aria-label={name}
      className="outline-none"
    >
      {gap && (
        <ThreadRule className="py-3">
          {t(gap === "deleted" ? "run.thread.gapDeleted" : "run.thread.gapUnreadable")}
        </ThreadRule>
      )}
      {given?.reported_history && <ReportedHistory lines={given.reported_history} />}
      {/* Its row alone: nothing was said, and there is no other version. */}
      <UserTurn className={cn(!versions && !resumed && "not-has-[>:nth-child(2)]:hidden")}>
        {given ? (
          <PersonSide run={given} sent={sent} answer={answer} files={files} onOpenFile={openFile} />
        ) : !read && query.error ? (
          <RunsReadError
            message={t("run.thread.partError")}
            error={query.error}
            retry={() => void query.refetch()}
          />
        ) : (
          holdsPlace && (opens || !wordless) && <UserTurnSkeleton width="w-2/5" />
        )}
        {!resumed && <UserTurnFooter said={words ? () => words : undefined} versions={versions} />}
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
                  <TranscriptFilesContext value={named}>{content}</TranscriptFilesContext>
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
          <div className="mt-2 flex flex-col gap-2 empty:hidden">
            {outcome.file_counts.output > 0 && (
              <div className="flex flex-wrap gap-1.5">
                <MessageFiles
                  runId={outcome.id}
                  count={outcome.file_counts.output}
                  query={files}
                  onOpen={openFile}
                />
              </div>
            )}
            {failure !== null && <PartFailure status={outcome.status} text={failure} />}
            {inStoredChat && last && neverStarted && !outcome.can_message && outcome.packageId && (
              <MessageRerun run={outcome} packageId={outcome.packageId} />
            )}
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
            outcome && <PartSignature run={outcome} name={name} items={work.items} panel={panel} />
          )}
          {numbered && <PartRun run={run} name={name} current={current} panel={panel} />}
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

/** Which run it is, at the end of the row: how long it took, what it is at, its number at the edge. */
function PartRun({
  run,
  name,
  current,
  panel,
}: {
  run: MessageRun;
  /** None for a run without a number. */
  name: string | undefined;
  /** It is the one selected: it leads nowhere. */
  current: boolean;
  panel: PartPanel;
}) {
  const { t } = useTranslation("chat");
  return (
    <div className="text-muted-foreground ml-auto flex shrink-0 items-center gap-1.5 text-xs tabular-nums">
      {/* The row's left has the clock until then. */}
      {isTerminalRunStatus(run.status) && (
        <RunDuration
          status={run.status}
          startedAt={run.started_at}
          duration={run.duration}
          className="after:ml-1.5 after:content-['·']"
        />
      )}
      <RunStatusMark status={shownRunStatus(run)} />
      {!current && panel.href ? (
        <Link
          {...pageLink(run, panel)}
          to={panel.href}
          className="ring-offset-background focus-visible:ring-ring hover:text-foreground rounded-sm hover:underline focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none"
        >
          {name ?? t("run.openPage")}
        </Link>
      ) : (
        name && <span className={cn(current && "text-primary")}>{name}</span>
      )}
    </div>
  );
}

/** What the agent's row holds once the run ended, as under a reply of the chat. */
function PartSignature({
  run,
  name,
  items,
  panel,
}: {
  run: EnrichedRun;
  name: string | undefined;
  items: readonly TranscriptItem[];
  panel: PartPanel;
}) {
  const { t } = useTranslation("chat");
  const { traceHref, onOpenTrace, tab, page } = panel;
  const said = items
    .flatMap((item) => (item.kind === "message" ? [writtenText(item)] : []))
    .join("\n\n");
  return (
    <TurnSignature
      model={run.model_label}
      connection={run.model_connection_label}
      failed={isFailedRunStatus(run.status)}
      said={said ? () => said : undefined}
      trace={
        traceHref || onOpenTrace
          ? {
              current: tab === "trace" && (!page || page.kind === "line"),
              "aria-label": name && `${t("context.tabs.trace")} · ${name}`,
              onClick: onOpenTrace,
              render: traceHref ? <Link {...pageLink(run, panel)} to={traceHref} /> : undefined,
            }
          : undefined
      }
    />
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
