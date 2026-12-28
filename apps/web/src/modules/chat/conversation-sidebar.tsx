// SPDX-License-Identifier: Apache-2.0

import { useCallback, type Dispatch } from "react";
import { useTranslation } from "react-i18next";
import { revealThreadItem } from "@appstrate/module-chat/reveal-tool-call";
import type { ThreadItem } from "@appstrate/module-chat/ui";
import { LOCAL_STORAGE_KEYS } from "@appstrate/ui/local-storage";
import { Spinner } from "@appstrate/ui/components/spinner";
import { FileArtifact } from "../../components/file-artifact";
import { PanelContent } from "../../components/side-panel/panel-content";
import { usePanelFrame } from "../../components/side-panel/panel-frame";
import { PanelPage, type PanelNav } from "../../components/side-panel/panel-page";
import { createPanelWidth } from "../../components/side-panel/panel-width";
import { SidePanel } from "../../components/side-panel/side-panel";
import { SidePanelToggle } from "../../components/side-panel/side-panel-toggle";
import { useFile } from "../../hooks/use-files";
import { useCurrentSpaceId, useCurrentOrgId } from "../../hooks/use-scope";
import { otherSpaceFileContext } from "../../lib/file-link";
import { localViewableFile } from "../../lib/files";
import { AssistantCallPage } from "./assistant-call-page";
import { AssistantCallsPage } from "./assistant-calls-page";
import { ConversationAccessPage } from "./conversation-access-page";
import { ConversationAgentPage } from "./conversation-agent-page";
import { AgentsSkeleton, ConversationAgents } from "./conversation-agents-tab";
import { ConversationFiles } from "./conversation-files-tab";
import { ConversationOverview } from "./conversation-overview";
import type {
  ConversationSidebarAction,
  ConversationSidebarState,
  LocalSidebarFile,
  PanelPage as Page,
  SidebarFile,
  StoredSidebarFile,
} from "./conversation-sidebar-state";
import { useConversationTabs } from "./use-conversation-tabs";

const CONVERSATION_CONTEXT_PANEL_ID = "conversation-context-panel";

const PANEL_WIDTH = createPanelWidth(LOCAL_STORAGE_KEYS.chatPanelWidth, 400);

/** The shell header's button for the closed context panel, which counts the agents that go. */
export function ConversationContextToggle({
  expanded,
  activeRuns,
  dispatch,
}: {
  expanded: boolean;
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
      open={expanded}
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

/** A page's file: its own header and body fill the page, without a frame of their own. */
const FILE_CLASS = "h-full rounded-none border-0";

function StoredFile({ file }: { file: StoredSidebarFile }) {
  const { t } = useTranslation("chat");
  const orgId = useCurrentOrgId();
  const currentSpaceId = useCurrentSpaceId();
  const { data, isLoading, error } = useFile(
    file.id,
    otherSpaceFileContext(file.spaceId, orgId, currentSpaceId),
    { spanning: !file.spaceId },
  );

  return (
    <FileArtifact
      fileId={file.id}
      file={data}
      isLoading={isLoading}
      error={error}
      // The name it was opened under may be a link's text: its own replaces it once read.
      fallbackName={data?.name || file.name || t("context.file.untitled")}
      className={FILE_CLASS}
    />
  );
}

/** A file picked in the composer: the browser's own copy, nothing to fetch. */
function LocalFile({ file }: { file: LocalSidebarFile }) {
  const { t } = useTranslation("chat");
  const viewable = localViewableFile(file.local, file.url);
  return (
    <FileArtifact
      fileId={viewable.id}
      file={viewable}
      isLoading={false}
      error={null}
      fallbackName={file.local.name || t("context.file.untitled")}
      className={FILE_CLASS}
    />
  );
}

export function FilePage({ file, nav }: { file: SidebarFile; nav: PanelNav }) {
  return (
    <PanelPage nav={nav} wide>
      {"local" in file ? <LocalFile file={file} /> : <StoredFile file={file} />}
    </PanelPage>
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
  active,
  conversationId,
  dispatch,
  onShowInThread,
}: {
  page: Page;
  nav: PanelNav;
  /** The thread does not hold the item it shows. */
  missing: boolean;
  active: boolean;
  /** "See in the thread": bring a call's or an agent's line into view. */
  onShowInThread: (item: ThreadItem) => void;
} & Pick<ConversationContextProps, "conversationId" | "dispatch">) {
  switch (page.kind) {
    case "agent":
      return (
        <ConversationAgentPage
          id={page.id}
          active={active}
          nav={nav}
          missing={missing}
          onShowInThread={() => onShowInThread({ kind: "run", id: page.id })}
          dispatch={dispatch}
        />
      );
    case "file":
      return <FilePage file={page.file} nav={nav} />;
    case "calls":
      return (
        <AssistantCallsPage
          conversationId={conversationId}
          active={active}
          nav={nav}
          dispatch={dispatch}
        />
      );
    case "call":
      return (
        <AssistantCallPage
          conversationId={conversationId}
          active={active}
          callId={page.id}
          nav={nav}
          missing={missing}
          onShowInThread={() => onShowInThread({ kind: "call", id: page.id })}
          dispatch={dispatch}
        />
      );
    case "access":
      return <ConversationAccessPage conversationId={conversationId} nav={nav} />;
  }
}

function pageKey(page: Page): string {
  const file = page.kind === "file" ? page.file : null;
  const shown = file ? ("local" in file ? file.url : file.id) : "id" in page ? page.id : "";
  return `${page.kind}:${shown}`;
}

/** What the panel holds, docked or in the phone's sheet: its three tabs, and the pages over them. */
export function ConversationContext({ conversationId, state, dispatch }: ConversationContextProps) {
  // The docked panel stays mounted while closed (for its movement): its reads wait until it is open.
  const active = state.expanded;
  const { t } = useTranslation(["chat", "agents"]);
  const { tabs, tab, going } = useConversationTabs(state.activeTab, conversationId, active);
  const frame = usePanelFrame();
  const showInThread = (item: ThreadItem) =>
    frame?.reachPage(() =>
      // Missed, the panel opens again on the call or the agent to say so.
      dispatch({ type: "revealed", item, found: revealThreadItem(item) }),
    );
  const tabProps = { conversationId, active, dispatch };

  return (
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
      pageName={(page) => (page.kind === "calls" ? t("context.calls.title") : undefined)}
      onBack={() => dispatch({ type: "back" })}
      renderPage={(page, { nav, shown }) => (
        <OpenPage
          page={page}
          nav={nav}
          missing={state.revealMissed && shown}
          onShowInThread={showInThread}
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
      ) : (
        <ConversationOverview {...tabProps} />
      )}
    </PanelContent>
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
  const setOpen = useCallback(
    (open: boolean) => dispatch({ type: open ? "open" : "close" }),
    [dispatch],
  );
  const setEnlarged = useCallback(
    (enlarged: boolean) => dispatch({ type: "enlarge", enlarged }),
    [dispatch],
  );
  return (
    <SidePanel
      id={CONVERSATION_CONTEXT_PANEL_ID}
      label={t("context.label")}
      open={state.expanded}
      onOpenChange={setOpen}
      enlarged={state.enlarged}
      onEnlargedChange={setEnlarged}
      subject={<span className="truncate">{title}</span>}
      width={PANEL_WIDTH}
    >
      <ConversationContext {...context} />
    </SidePanel>
  );
}
