// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation with an agent, in the chat: the thread and the box of its runs' page, at an address
 * that names no run. What differs from that page is listed in `DESIGN_SYSTEM.md`.
 */

import { useState, type ReactNode } from "react";
import { Ellipsis, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { NamedConversation } from "@appstrate/module-chat/unread";
import type { EnrichedRun } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { HeaderActionButton } from "../../components/header-action-button";
import { AgentConversationSkeleton, RunTabSkeleton } from "../../components/loading-skeletons";
import { ErrorState, ResourceErrorState } from "../../components/page-states";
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
import { useThread } from "../../components/run-thread/use-thread";
import { ShellHeaderActions } from "../../components/shell-header-slots";
import { shownPage } from "../../components/side-panel/stacked-page";
import { SkeletonLine } from "../../components/skeleton-line";
import { SpaceReadersIcon } from "../../components/space-readers";
import { ReadSpaceProvider } from "../../hooks/read-space";
import { useExchange, type MessageRun } from "../../hooks/use-run-conversation";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import { useReadShownRun } from "../../hooks/use-run-reads";
import { useRefreshOnPublishedFiles, useRunTranscriptIn } from "../../hooks/use-run-transcript";
import { useRun } from "../../hooks/use-runs";
import { isQueryInFlight } from "../../lib/query-state";
import { lineShown, NO_PAGES } from "../../lib/run-panel";
import { TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../../lib/toolbar-button";
import { AgentConversationMenu } from "./agent-conversation-menu";
import { useConversationAgentName } from "./use-agent-conversation-name";
import {
  useAgentConversationPanel,
  type AgentConversationPanel,
} from "./use-agent-conversation-panel";

/** Keyed by its conversation. Read in the space of its runs, whatever the address's scope. */
export function AgentConversation({ conversation }: { conversation: NamedConversation }) {
  return (
    <ReadSpaceProvider spaceId={conversation.spaceId}>
      <ExchangeScope>
        <OpenedConversation conversation={conversation} />
      </ExchangeScope>
    </ReadSpaceProvider>
  );
}

function OpenedConversation({ conversation }: { conversation: NamedConversation }) {
  // The branch it opens on: a run its person sends from elsewhere moves nothing on screen.
  const [openedOn] = useState(conversation.runId);
  const panel = useAgentConversationPanel();
  const query = useRun(openedOn);
  const run = query.isPlaceholderData ? undefined : query.data;
  if (run) return <ConversationThread conversation={conversation} run={run} panel={panel} />;
  const { spaceId, agent } = conversation;
  return (
    <ConversationFrame
      conversation={conversation}
      last={{ id: openedOn, spaceId, packageId: agent.packageId }}
      panel={panel}
    >
      {isQueryInFlight(query) || query.isPlaceholderData ? (
        <AgentConversationSkeleton spaceId={spaceId} deleted={agent.packageId === null} />
      ) : (
        <ResourceErrorState error={query.error} />
      )}
    </ConversationFrame>
  );
}

/** Opened on `run`, on its branch until another one is chosen. */
function ConversationThread({
  conversation,
  run,
  panel,
}: {
  conversation: NamedConversation;
  run: EnrichedRun;
  panel: AgentConversationPanel;
}) {
  const agentName = useConversationAgentName();
  const [on, setOn] = useState(run.id);
  const exchange = useExchange(run);
  const thread = useThread(exchange, on);
  const { last } = thread;
  const { state, tab, openPage, openTab } = panel;
  const shownRunId = panel.pickedRunId ?? last.id;
  return (
    <ConversationFrame conversation={conversation} last={last} panel={panel}>
      {exchange.loading ? (
        <AgentConversationSkeleton
          spaceId={conversation.spaceId}
          deleted={conversation.agent.packageId === null}
        />
      ) : (
        <>
          <ReadLastRun key={last.id} runId={last.id} />
          <RunJournal
            thread={thread}
            agentName={agentName(conversation.agent)}
            onVersion={({ id }) =>
              () =>
                setOn(id)
              }
            panel={{
              runId: shownRunId,
              tab: state.open ? tab : null,
              page: state.open && state.pagesOf === shownRunId ? shownPage(state.pages) : null,
              onOpen: (opened) => (page) => openPage(opened.id, page),
              onOpenTab: (opened, next) => () => openTab(opened.id, next),
            }}
          />
        </>
      )}
    </ConversationFrame>
  );
}

/** What showing a run does, as its page does it. Keyed by the run. */
function ReadLastRun({ runId }: { runId: string }) {
  const { data, isPlaceholderData } = useRun(runId);
  const run = isPlaceholderData ? undefined : data;
  useReadShownRun(run);
  useRefreshOnPublishedFiles(useRunTranscriptIn(run), runId, run?.spaceId);
  return null;
}

/** The conversation's place in the shell: its header, and its side panel beside `children`. */
function ConversationFrame({
  conversation,
  last,
  panel,
  children,
}: {
  conversation: NamedConversation;
  /** The run its thread ends on. */
  last: Pick<MessageRun, "id" | "spaceId" | "packageId">;
  panel: AgentConversationPanel;
  children: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const runHref = useRunPageLink()(last);
  const label = t("threads.actions.conversation");
  return (
    <>
      <ShellHeaderActions>
        {/* The « … » names the space too. */}
        <div className="contents @max-lg/bar:hidden">
          <SpaceReadersIcon spaceId={conversation.spaceId} />
        </div>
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
        <AgentConversationMenu conversation={conversation} active inHeader>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            title={label}
            data-testid="chat-conversation-menu"
          >
            <Ellipsis className="size-4" />
          </Button>
        </AgentConversationMenu>
        <RunPanelToggle panel={panel} />
      </ShellHeaderActions>
      <div className="bg-canvas flex size-full min-h-0 min-w-0 flex-col overflow-hidden">
        {children}
      </div>
      <ConversationPanel
        conversation={conversation}
        panel={panel}
        runId={panel.pickedRunId ?? last.id}
      />
    </>
  );
}

/** The side panel of a run's page, for the run `runId` of the conversation. */
function ConversationPanel({
  conversation: { agent },
  panel,
  runId,
}: {
  conversation: NamedConversation;
  panel: AgentConversationPanel;
  runId: string;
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
      <ConversationRunTab key={runId} run={run} title={title} panel={panel} />
    </RunSidePanel>
  );
}

/** Mounted while the panel is drawn: what is closed reads nothing. */
function ConversationRunTab({
  run,
  title,
  panel,
}: {
  run: EnrichedRun;
  title: string;
  panel: AgentConversationPanel;
}) {
  const view = useRunView(run, { memories: true });
  const [turns, setTurns] = useState(false);
  const { state, dispatch, filter } = panel;
  return (
    <RunTab
      tab={panel.tab}
      view={view}
      title={title}
      turnsDetail={{ open: turns, onOpen: () => setTurns(true), onClose: () => setTurns(false) }}
      trace={{ key: filter ?? "", opening: { filter }, over: lineShown(state, run.id) }}
      onSelectTab={panel.selectTab}
      onOpenLine={(id, among) => dispatch({ type: "open-page", page: { kind: "line", id, among } })}
      onOpenOutput={(id) => panel.openPage(run.id, { kind: "line", id })}
      onOpenFile={(file) => dispatch({ type: "open-page", page: { kind: "file", file } })}
    />
  );
}
