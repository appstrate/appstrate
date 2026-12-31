// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation with an agent, in the chat: the thread and the box of its runs' page, at an address
 * that names no run. What differs from that page is listed in `DESIGN_SYSTEM.md`.
 */

import { useEffect, useEffectEvent, useLayoutEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { canReadRuns } from "@appstrate/core/permissions";
import { Link } from "react-router";
import {
  NEW_DRAFT_KEY,
  ChatConversationMenu,
  type NewMessage,
  type RecipientSlot,
} from "@appstrate/module-chat/ui";
import type { AgentConversationRow } from "@appstrate/module-chat/unread";
import type { EnrichedRun } from "@appstrate/shared-types";
import { HeaderActionButton } from "../../components/header-action-button";
import { AgentConversationSkeleton, RunTabSkeleton } from "../../components/loading-skeletons";
import { ErrorState, ResourceErrorState } from "../../components/page-states";
import { RenameModal } from "../../components/rename-modal";
import { RunSidePanel } from "../../components/run-detail/run-panel";
import {
  RunPanelFrame,
  RunPanelSubject,
  RunPanelToggle,
} from "../../components/run-detail/run-panel-frame";
import { RunTab } from "../../components/run-detail/run-tab";
import { useRunView } from "../../components/run-detail/use-run-view";
import { ExchangeScope } from "../../components/run-thread/exchange-scope";
import { RunJournal } from "../../components/run-thread/run-journal";
import {
  moveMessage,
  ThreadConversationContext,
  useThreadDrafts,
} from "../../components/run-thread/thread-drafts";
import { useBranch } from "../../components/run-thread/use-thread";
import { ShellHeaderActions } from "../../components/shell-header-slots";
import { shownPage } from "../../components/side-panel/stacked-page";
import { SkeletonLine } from "../../components/skeleton-line";
import { SpaceReadersIcon } from "../../components/space-readers";
import { isUnreadable } from "../../api/errors";
import { ReadSpaceProvider } from "../../hooks/read-space";
import { refreshChatSession } from "../../hooks/use-global-run-sync";
import { usePermissions } from "../../hooks/use-permissions";
import { useExchange, useThreadSpend } from "../../hooks/use-run-exchange";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import { useRun } from "../../hooks/use-runs";
import { isQueryInFlight } from "../../lib/query-state";
import { lineRead, NO_PAGES, type RunPanelPage } from "../../lib/run-panel";
import { TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../../lib/toolbar-button";
import { drafts } from "../../stores/composer-drafts";
import { renderSpaces } from "./render-spaces";
import { AgentWelcome } from "./agent-welcome";
import {
  useAgentConversations,
  useConversationAgentName,
  type OpenAgentConversation,
} from "./use-agent-conversations";
import {
  useAgentConversationPanel,
  type AgentConversationPanel,
} from "./use-agent-conversation-panel";
import { useChatCan, useChatTranslate } from "./use-chat-runtime";

/** What becomes of the first message of a conversation the chat does not hold yet. */
export interface FirstMessage {
  onSending: () => void;
  /** Accepted as `run`: the chat holds the conversation. */
  onStored: (run: EnrichedRun) => void;
  /** Refused, or its answer lost. */
  onFailed: () => void;
}

interface Opened {
  conversation: OpenAgentConversation;
  /** What its first message begins with. */
  draft?: NewMessage | null;
  /** Whom it is for, while it is new. */
  recipient?: RecipientSlot;
  /** Set until the chat stores it: whom to tell of the message that does. */
  first?: FirstMessage;
}

/** Where its message is written until it is sent: with the new conversation, or what starts from a run. */
const startKey = ({ runId }: OpenAgentConversation) =>
  runId === null ? NEW_DRAFT_KEY : `from:${runId}`;

/** Writes `given` in the draft `key`, unless it is what is there. */
function fill(key: string, { text, files }: NewMessage) {
  const held = drafts.get(key);
  if (held.text === text && held.files.length === files.length) return;
  drafts.end(key);
  drafts.write(key, text, null);
  for (const file of files) drafts.add(key, file, { after: null });
}

/** Keyed by its conversation. Read in the space of its runs, whatever the address's scope. */
export function AgentConversation(opened: Opened) {
  const { conversation, draft, first } = opened;
  const draftKey = first ? startKey(conversation) : conversation.id;
  const onOpen = useEffectEvent(() => {
    if (draft) fill(draftKey, draft);
  });
  useLayoutEffect(() => onOpen(), []);
  return (
    <ReadSpaceProvider spaceId={conversation.spaceId}>
      <ExchangeScope draftKey={draftKey}>
        <OpenedConversation {...opened} />
      </ExchangeScope>
    </ReadSpaceProvider>
  );
}

function OpenedConversation({ conversation, recipient, first }: Opened) {
  const { id, runId, agent, spaceId } = conversation;
  const agentName = useConversationAgentName();
  const panel = useAgentConversationPanel();
  // What is sent here is its last message before the chat says so.
  const [sent, setSent] = useState<{ after: string | null; runId: string } | null>(null);
  const lastId = sent?.after === runId ? sent.runId : runId;
  const query = useRun(lastId ?? undefined);
  const read = query.isPlaceholderData ? undefined : query.data;
  const inFlight = isQueryInFlight(query) || query.isPlaceholderData;
  // The last message moved elsewhere: the thread stays until the new one is read.
  const [shown, setShown] = useState(read);
  if (read && read !== shown) setShown(read);
  const last = read ?? (inFlight ? shown : undefined);
  // Its runs are out of reach, the space lost maybe: only a read of the conversation says it is too.
  const { can, ready } = usePermissions();
  const lost = isUnreadable(query.error) || (ready && !canReadRuns(can));
  const qc = useQueryClient();
  useEffect(() => {
    if (lost) refreshChatSession(qc, id);
  }, [lost, qc, id]);
  const thread = useThreadDrafts();
  const stored = !first;
  // Its first message may be stored though its answer was lost.
  useLayoutEffect(() => {
    if (stored) moveMessage(thread, id);
  }, [stored, thread, id]);
  // One frame, whatever is read: a dialog its header opened stays.
  return (
    <ConversationFrame conversation={conversation} stored={stored} lastId={lastId} panel={panel}>
      <ThreadConversationContext
        value={{
          id,
          stored,
          onSending: () => {
            if (!first) return;
            moveMessage(thread, id);
            first.onSending();
          },
          onSent: (run) => {
            setSent({ after: runId, runId: run.id });
            first?.onStored(run);
          },
          onFailed: () => {
            if (first) {
              moveMessage(thread, startKey(conversation));
              first.onFailed();
            }
            refreshChatSession(qc, id);
          },
        }}
      >
        {lastId === null ? (
          <AgentWelcome
            packageId={agent.packageId!}
            agentName={agentName(agent)}
            spaceId={spaceId}
            recipient={recipient}
          />
        ) : last ? (
          <ConversationThread agentName={agentName(agent)} last={last} panel={panel} />
        ) : inFlight ? (
          <AgentConversationSkeleton spaceId={spaceId} deleted={agent.packageId === null} />
        ) : (
          <ResourceErrorState error={query.error} />
        )}
      </ThreadConversationContext>
    </ConversationFrame>
  );
}

function ConversationThread({
  agentName,
  last,
  panel,
}: {
  agentName: string;
  last: EnrichedRun;
  panel: AgentConversationPanel;
}) {
  const thread = useBranch(useExchange(last), last);
  const { state, tab, openPage, openTab } = panel;
  const shownRunId = panel.pickedRunId ?? last.id;
  return (
    <RunJournal
      thread={thread}
      agentName={agentName}
      panel={{
        runId: shownRunId,
        tab: state.open ? tab : null,
        page: state.open && state.pagesOf === shownRunId ? shownPage(state.pages) : null,
        onOpen: (opened) => (page) => openPage(opened.id, page),
        onOpenTab: (opened, next) => () => openTab(opened.id, next),
      }}
    />
  );
}

/** The conversation's place in the shell: its header, and its side panel beside `children`. */
function ConversationFrame({
  conversation,
  stored,
  lastId,
  panel,
  children,
}: {
  conversation: OpenAgentConversation;
  /** Else there is nothing to rename nor to take out of the chat. */
  stored: boolean;
  /** The run its thread ends on: without one, there is nothing to open nor to list. */
  lastId: string | null;
  panel: AgentConversationPanel;
  children: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const { spaceId, agent } = conversation;
  const runPage = useRunPageLink();
  const runHref = lastId && runPage({ id: lastId, spaceId, packageId: agent.packageId });
  const mayWrite = useChatCan();
  const translate = useChatTranslate();
  const agentConversations = useAgentConversations();
  return (
    <>
      <ShellHeaderActions>
        <SpaceReadersIcon spaceId={spaceId} />
        {runHref && (
          <HeaderActionButton
            className={TOOLBAR_PHONE_ICON}
            title={t("agentConversation.openInRuns")}
            render={<Link to={runHref} />}
          >
            <Play />
            <span className={TOOLBAR_PHONE_LABEL}>{t("agentConversation.openInRuns")}</span>
          </HeaderActionButton>
        )}
        {conversation.runId !== null && (
          <ChatConversationMenu
            session={conversation}
            t={translate}
            can={(permission) => stored && mayWrite(permission)}
            renderSpaces={renderSpaces}
            agentConversations={agentConversations}
            RenameModal={RenameModal}
          />
        )}
        {lastId && <RunPanelToggle panel={panel} />}
      </ShellHeaderActions>
      <div className="bg-canvas flex size-full min-h-0 min-w-0 flex-col overflow-hidden">
        {children}
      </div>
      {lastId && (
        <ConversationPanel
          agent={agent}
          panel={panel}
          runId={panel.pickedRunId ?? lastId}
          lastId={lastId}
        />
      )}
    </>
  );
}

/** The side panel of a run's page, for the run `runId` of the conversation. */
function ConversationPanel({
  agent,
  panel,
  runId,
  lastId,
}: {
  agent: AgentConversationRow["agent"];
  panel: AgentConversationPanel;
  runId: string;
  /** The run its thread ends on. */
  lastId: string;
}) {
  const { t } = useTranslation("agents");
  const agentName = useConversationAgentName();
  const { data, isPlaceholderData, error } = useRun(runId);
  const run = isPlaceholderData ? undefined : data;
  const { packageId, icon, color } = agent;
  const label = agentName(agent);
  const named = { label, ...(packageId && { agent: { id: packageId, name: label, icon, color } }) };
  if (!run) {
    return (
      <RunPanelFrame
        panel={panel}
        runId={runId}
        subject={
          <RunPanelSubject agent={named}>
            <SkeletonLine className="w-20" />
          </RunPanelSubject>
        }
        pages={NO_PAGES}
        renderPage={() => null}
      >
        {error ? <ErrorState error={error} compact /> : <RunTabSkeleton tab={panel.tab} />}
      </RunPanelFrame>
    );
  }
  const title = t("run.breadcrumb", { number: run.runNumber });
  return (
    <RunSidePanel panel={panel} run={run} agent={named} title={title}>
      <ConversationRunTab key={runId} run={run} lastId={lastId} title={title} panel={panel} />
    </RunSidePanel>
  );
}

/** Mounted while the panel is drawn: what is closed reads nothing. */
function ConversationRunTab({
  run,
  lastId,
  title,
  panel,
}: {
  run: EnrichedRun;
  lastId: string;
  title: string;
  panel: AgentConversationPanel;
}) {
  const view = useRunView(run, { memories: true });
  const threadSpend = useThreadSpend(view.run, lastId);
  const [turns, setTurns] = useState(false);
  const { state, dispatch, filter } = panel;
  // As from the thread: the panel's state follows no address here, which would tell it the run.
  const openPage = (page: RunPanelPage) =>
    dispatch({ type: "show-page", runId: run.id, page, moves: false });
  return (
    <RunTab
      tab={panel.tab}
      view={view}
      threadSpend={threadSpend}
      title={title}
      turnsDetail={{ open: turns, onOpen: () => setTurns(true), onClose: () => setTurns(false) }}
      trace={{ key: filter ?? "", opening: { filter }, over: lineRead(state, run.id) }}
      onSelectTab={panel.selectTab}
      onOpenLine={(id, among) => openPage({ kind: "line", id, among })}
      onOpenOutput={(id) => panel.openPage(run.id, { kind: "line", id })}
      onOpenFile={(file) => openPage({ kind: "file", file })}
    />
  );
}
