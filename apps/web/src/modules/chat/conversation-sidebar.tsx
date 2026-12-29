// SPDX-License-Identifier: Apache-2.0

import { useState, type Dispatch } from "react";
import { useTranslation } from "react-i18next";
import { revealThreadItem } from "@appstrate/module-chat/reveal-tool-call";
import type { ThreadItem } from "@appstrate/module-chat/ui";
import { LOCAL_STORAGE_KEYS } from "@appstrate/ui/local-storage";
import { Spinner } from "@appstrate/ui/components/spinner";
import {
  createTranscriptHolder,
  TranscriptHolderContext,
} from "@appstrate/ui/transcript/use-transcript";
import { FilePage } from "../../components/side-panel/file-page";
import { PanelContent } from "../../components/side-panel/panel-content";
import { usePanelFrame } from "../../components/side-panel/panel-frame";
import type { PanelNav } from "../../components/side-panel/panel-page";
import { createPanelWidth } from "../../components/side-panel/panel-width";
import { SidePanel } from "../../components/side-panel/side-panel";
import { SidePanelToggle } from "../../components/side-panel/side-panel-toggle";
import { ConversationAccessPage } from "./conversation-access-page";
import { ConversationAgentLinePage, ConversationAgentPage } from "./conversation-agent-page";
import { AgentsSkeleton, ConversationAgents } from "./conversation-agents-tab";
import { ConversationFiles } from "./conversation-files-tab";
import { ConversationLinePage } from "./conversation-line-page";
import { ConversationOverview } from "./conversation-overview";
import {
  lineRead,
  type ConversationSidebarAction,
  type ConversationSidebarState,
  type PanelPage as Page,
} from "./conversation-sidebar-state";
import { ConversationTrace } from "./conversation-trace-tab";
import { useConversationTabs } from "./use-conversation-tabs";

const CONVERSATION_CONTEXT_PANEL_ID = "conversation-context-panel";

const PANEL_WIDTH = createPanelWidth(LOCAL_STORAGE_KEYS.chatPanelWidth, 400);

/** The shell header's button for the closed context panel, which counts the agents that go. */
export function ConversationContextToggle({
  open,
  activeRuns,
  dispatch,
}: {
  open: boolean;
  /** The agents the conversation launched that go. */
  activeRuns: number;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const show = t("context.show");
  const going = activeRuns > 0;
  return (
    <SidePanelToggle
      panelId={CONVERSATION_CONTEXT_PANEL_ID}
      open={open}
      label={going ? `${show} · ${t("agentsBand.running", { count: activeRuns })}` : show}
      lead={
        going ? (
          <span className="text-primary flex items-center gap-1 text-xs tabular-nums">
            <Spinner className="size-3.5" />
            {activeRuns}
          </span>
        ) : null
      }
      onOpen={() => dispatch({ type: "open" })}
    />
  );
}

interface ConversationContextProps {
  conversationId: string | null;
  state: ConversationSidebarState;
  dispatch: Dispatch<ConversationSidebarAction>;
}

function OpenPage({
  page,
  nav,
  missing,
  conversationId,
  state,
  dispatch,
  onShowInThread,
}: {
  page: Page;
  nav: PanelNav;
  /** The thread does not hold the item it shows. */
  missing: boolean;
  /** "See in the thread": bring a call's or an agent's line into view. */
  onShowInThread: (item: ThreadItem) => void;
} & ConversationContextProps) {
  switch (page.kind) {
    case "agent":
      return (
        <ConversationAgentPage
          id={page.id}
          nav={nav}
          missing={missing}
          onShowInThread={() => onShowInThread({ kind: "run", id: page.id })}
          over={lineRead(state, page.id)}
          dispatch={dispatch}
        />
      );
    case "file":
      return <FilePage file={page.file} nav={nav} />;
    case "line": {
      const { runId, id, among } = page;
      const line = {
        id,
        among,
        nav,
        onTurn: (next: string) => dispatch({ type: "open-page", page: { ...page, id: next } }),
      };
      return runId === null ? (
        <ConversationLinePage
          {...line}
          conversationId={conversationId}
          missing={missing}
          onShowInThread={onShowInThread}
          onOpenAgent={(agent, back) =>
            dispatch({ type: "open-page", page: { kind: "agent", id: agent }, back })
          }
        />
      ) : (
        <ConversationAgentLinePage
          {...line}
          runId={runId}
          onOpenFile={(file) =>
            dispatch({ type: "open-page", page: { kind: "file", file }, back: nav.label })
          }
        />
      );
    }
    case "access":
      return <ConversationAccessPage conversationId={conversationId} nav={nav} />;
  }
}

/** The lines of a Trace turn from one to the next. */
function pageKey(page: Page): string {
  switch (page.kind) {
    case "agent":
      return `agent:${page.id}`;
    case "file":
      return `file:${"local" in page.file ? page.file.url : page.file.id}`;
    case "line":
      return `line:${page.runId}`;
    case "access":
      return page.kind;
  }
}

const isLine = (page: Page) => page.kind === "line";

/** What the panel holds, docked or in the phone's sheet: its tabs, and the pages over them. */
export function ConversationContext({ conversationId, state, dispatch }: ConversationContextProps) {
  const { t } = useTranslation(["chat", "agents"]);
  const { tabs, tab, going } = useConversationTabs(state.activeTab, conversationId);
  const frame = usePanelFrame();
  // An agent's page and those of its lines read its transcript once.
  const [transcripts] = useState(createTranscriptHolder);
  const showInThread = (item: ThreadItem) =>
    frame.reachPage(() =>
      // Missed, the panel opens again on the call or the agent to say so.
      dispatch({ type: "revealed", item, found: revealThreadItem(item) }),
    );
  const tabProps = { conversationId, dispatch };

  return (
    <TranscriptHolderContext value={transcripts}>
      <PanelContent
        label={t("context.label")}
        tabs={tabs.map(({ id, label, count }) => ({
          id,
          label,
          count,
          note:
            id === "agents" && going > 0 ? (
              <span className="text-primary flex items-center gap-1 font-normal tabular-nums">
                <Spinner className="size-3.5" />
                <span aria-hidden="true">{going}</span>
                <span className="sr-only">{t("agents:runs.subRunsActive", { count: going })}</span>
              </span>
            ) : null,
        }))}
        tab={tab?.id ?? null}
        onTabChange={(next) => dispatch({ type: "select-tab", tab: next })}
        pages={state.pages}
        pageKey={pageKey}
        besideList={isLine}
        onBack={(left) => dispatch({ type: "back", left })}
        renderPage={(page, { nav, shown }) => (
          <OpenPage
            page={page}
            nav={nav}
            missing={state.revealMissed && shown}
            onShowInThread={showInThread}
            state={state}
            {...tabProps}
          />
        )}
      >
        {tab === null ? (
          <AgentsSkeleton />
        ) : tab.id === "agents" ? (
          <ConversationAgents {...tabProps} />
        ) : tab.id === "files" ? (
          <ConversationFiles {...tabProps} />
        ) : tab.id === "trace" ? (
          <ConversationTrace state={state} onShowInThread={showInThread} {...tabProps} />
        ) : (
          <ConversationOverview {...tabProps} />
        )}
      </PanelContent>
    </TranscriptHolderContext>
  );
}

/** The conversation's side panel. */
export function ConversationSidebar({
  title,
  ...context
}: ConversationContextProps & {
  /** The conversation's name, for the enlarged panel that covers the header's. */
  title: string;
}) {
  const { t } = useTranslation("chat");
  const { state, dispatch } = context;
  return (
    <SidePanel
      id={CONVERSATION_CONTEXT_PANEL_ID}
      label={t("context.label")}
      open={state.open}
      onClose={() => dispatch({ type: "close" })}
      enlarged={state.enlarged}
      onEnlargedChange={(enlarged) => dispatch({ type: "enlarge", enlarged })}
      subject={<span className="truncate">{title}</span>}
      width={PANEL_WIDTH}
    >
      <ConversationContext {...context} />
    </SidePanel>
  );
}
