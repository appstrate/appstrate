// SPDX-License-Identifier: Apache-2.0

import {
  Activity,
  useEffect,
  useRef,
  type Dispatch,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { PanelRightCloseIcon, PanelRightIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { revealThreadItem } from "@appstrate/module-chat/reveal-tool-call";
import type { ThreadItem } from "@appstrate/module-chat/ui";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { Sheet, SheetContent, SheetTitle } from "@appstrate/ui/components/sheet";
import { Spinner } from "@appstrate/ui/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@appstrate/ui/components/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";
import { AgentDetailPaneHeader } from "../../components/agent-detail/agent-detail-split";
import { FileArtifact } from "../../components/file-artifact";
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
import { PanelCloseButton, PanelPage, type PanelNav } from "./conversation-panel-page";
import {
  shownPage,
  type ConversationSidebarAction,
  type ConversationSidebarState,
  type ConversationSidebarTab,
  type LocalSidebarFile,
  type PanelPage as Page,
  type SidebarFile,
  type StackedPage,
  type StoredSidebarFile,
} from "./conversation-sidebar-state";
import { PanelResizeHandle } from "@/components/panel-resize";
import { useContextPanelWidth } from "./use-context-panel-width";
import { useConversationTabs } from "./use-conversation-tabs";
import { LG_AND_UP, useMediaQuery } from "../../hooks/use-media-query";

const CONVERSATION_CONTEXT_PANEL_ID = "conversation-context-panel";

/** The room left at the area's right edge for the thread's scrollbar, beside the floating panel. */
const SCROLLBAR_GUTTER = "1rem";

/** What the panel shows, a tab or a page: as tall as its content, up to the room it has. */
const LAYER_CLASS = "flex min-h-0 flex-1 flex-col";

/** The shell header's one control for the context panel, wherever it is drawn. */
export function ConversationContextToggle({
  expanded,
  activeRuns,
  dispatch,
}: {
  expanded: boolean;
  /** The agents the conversation launched that go: the closed panel's toggle counts them. */
  activeRuns: number;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const going = expanded ? 0 : activeRuns;
  const action = expanded ? t("context.hide") : t("context.show");
  const label = going > 0 ? `${action} · ${t("agentsBand.running", { count: going })}` : action;
  const Icon = expanded ? PanelRightCloseIcon : PanelRightIcon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size={going > 0 ? "sm" : "icon-sm"}
            className={cn(going > 0 && "gap-1.5 px-2")}
            aria-label={label}
            aria-expanded={expanded}
            aria-controls={CONVERSATION_CONTEXT_PANEL_ID}
            onClick={() => dispatch({ type: "toggle" })}
          />
        }
      >
        {going > 0 ? (
          <span className="text-primary flex items-center gap-1 text-xs tabular-nums">
            <Spinner className="size-3.5" />
            {going}
          </span>
        ) : null}
        <Icon />
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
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
    <PanelPage nav={nav}>
      {"local" in file ? <LocalFile file={file} /> : <StoredFile file={file} />}
    </PanelPage>
  );
}

interface ConversationContextProps {
  conversationId: string | null;
  state: ConversationSidebarState;
  dispatch: Dispatch<ConversationSidebarAction>;
  /** The phone's sheet has no header toggle beside it: it carries its own close. */
  closable: boolean;
  /** "See in the thread": bring a call's or an agent's line into view, where the panel leaves room for it. */
  onShowInThread: (item: ThreadItem) => void;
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
} & Pick<ConversationContextProps, "conversationId" | "dispatch" | "onShowInThread">) {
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

/** The panel's tabs: their names, what each holds once known, and how many agents go. */
function PanelTabs({
  tabs,
  going,
}: Pick<ReturnType<typeof useConversationTabs>, "tabs" | "going">) {
  const { t } = useTranslation(["chat", "agents"]);
  return (
    <div className="no-scrollbar scroll-fade-x h-full min-w-0 overflow-x-auto">
      <TabsList
        variant="line"
        aria-label={t("context.label")}
        className="h-full w-max justify-start"
      >
        {tabs.map(({ id, label, count }) => (
          <TabsTrigger
            key={id}
            value={id}
            className="h-full gap-1.5 px-2 py-0 focus-visible:ring-offset-0 focus-visible:ring-inset"
          >
            {label}
            {typeof count === "number" ? (
              <span className="text-muted-foreground font-normal tabular-nums">{count}</span>
            ) : null}
            {id === "agents" && going > 0 ? (
              <span className="text-primary flex items-center gap-1 font-normal tabular-nums">
                <Spinner className="size-3.5" />
                <span aria-hidden="true">{going}</span>
                <span className="sr-only">{t("agents:runs.subRunsActive", { count: going })}</span>
              </span>
            ) : null}
          </TabsTrigger>
        ))}
      </TabsList>
    </div>
  );
}

const SHOWN_TAB = "[role=tab][aria-selected=true]";

/**
 * The focus follows the pages: to a page's way back as it opens, and on the way back to the control
 * that opened it, scrolled to if the browser lost its place. A focus outside the panel stays there
 * when the pages close. A control that leads to another tab goes with its own: the tab that opened
 * takes the focus. `frame` holds one child per layer, the shown one last: React may not have drawn
 * yet a hidden one opened with it.
 */
function usePageFocus(
  frame: RefObject<HTMLDivElement | null>,
  pages: readonly StackedPage[],
  tab: ConversationSidebarTab | undefined,
) {
  /** The control last used in each layer. */
  const used = useRef<(HTMLElement | null)[]>([]);
  const before = useRef(pages);
  useEffect(() => {
    const lost = document.activeElement === document.body && used.current[0]?.isConnected === false;
    if (lost) frame.current?.querySelector<HTMLElement>(SHOWN_TAB)?.focus();
  }, [frame, tab]);
  useEffect(() => {
    const previous = before.current;
    before.current = pages;
    const layer = frame.current?.lastElementChild;
    if (previous === pages || !layer) return;
    const shown = pages[pages.length - 1];
    if (shown && !previous.includes(shown)) {
      layer.querySelector<HTMLElement>("[data-panel-back]")?.focus();
      return;
    }
    const focused = document.activeElement;
    if (focused && focused !== document.body && !frame.current?.contains(focused)) return;
    const opener = used.current[pages.length];
    const target = opener?.isConnected
      ? opener
      : layer.querySelector<HTMLElement>(`[data-panel-back], ${SHOWN_TAB}`);
    target?.focus();
  }, [frame, pages]);
  return (depth: number) => (event: MouseEvent) => {
    used.current[depth] = (event.target as Element).closest<HTMLElement>("button, a");
  };
}

function pageKey({ page }: StackedPage, index: number): string {
  const file = page.kind === "file" ? page.file : null;
  const shown = file ? ("local" in file ? file.url : file.id) : "id" in page ? page.id : "";
  return `${index}:${page.kind}:${shown}`;
}

/**
 * The panel's content, in the desktop column or in the phone's sheet: one block, the tabs in its
 * header band (Base UI wires the tab/tabpanel ARIA) over the selected tab's content, or the page
 * open over it. The tab and the pages under the shown one stay mounted, hidden, so the way back
 * finds each as it was. The block is as tall as what it shows, up to the room it has; past it, the
 * content scrolls inside. A file takes the whole height.
 */
export function ConversationContext({
  conversationId,
  state,
  dispatch,
  closable,
  onShowInThread,
}: ConversationContextProps) {
  // The desktop column stays mounted while closed (for its transition): its
  // reads wait until it is open. The phone's sheet unmounts its content when closed.
  const active = state.expanded;
  const { t } = useTranslation("chat");
  const { tabs, tab, going } = useConversationTabs(state.activeTab, conversationId, active);
  const { pages } = state;
  const frame = useRef<HTMLDivElement>(null);
  const recordUse = usePageFocus(frame, pages, tab?.id);
  const onClose = closable ? () => dispatch({ type: "toggle" }) : undefined;
  /** A page that names nothing under it stands over the list of calls, or over a tab. */
  const under = (index: number) =>
    pages[index]?.back ??
    (pages[index - 1]?.page.kind === "calls"
      ? t("context.calls.title")
      : (tab ?? tabs[tabs.length - 1]!).label);

  return (
    <div className={cn("flex min-h-0 flex-col p-3", shownPage(state)?.kind === "file" && "flex-1")}>
      {/* ONE block whatever it shows. It floats over the thread: rounder than a page's card, and lifted. */}
      <div
        ref={frame}
        className={cn(
          "bg-card text-card-foreground overflow-hidden rounded-2xl border shadow-xs",
          LAYER_CLASS,
        )}
      >
        <Activity mode={pages.length === 0 ? "visible" : "hidden"}>
          <Tabs
            value={tab?.id ?? null}
            onValueChange={(next) =>
              dispatch({ type: "select-tab", tab: next as ConversationSidebarTab })
            }
            className={LAYER_CLASS}
            onClickCapture={recordUse(0)}
          >
            <AgentDetailPaneHeader className="justify-between gap-2 px-2">
              <PanelTabs tabs={tabs} going={going} />
              {onClose ? <PanelCloseButton onClose={onClose} /> : null}
            </AgentDetailPaneHeader>
            {tab ? (
              <TabsContent value={tab.id} className="mt-0 min-h-0 overflow-auto">
                {tab.id === "agents" ? (
                  <ConversationAgents
                    conversationId={conversationId}
                    active={active}
                    dispatch={dispatch}
                  />
                ) : tab.id === "files" ? (
                  <ConversationFiles
                    conversationId={conversationId}
                    active={active}
                    dispatch={dispatch}
                  />
                ) : (
                  <ConversationOverview
                    conversationId={conversationId}
                    active={active}
                    dispatch={dispatch}
                  />
                )}
              </TabsContent>
            ) : (
              <AgentsSkeleton />
            )}
          </Tabs>
        </Activity>
        {pages.map((entry, index) => (
          <Activity
            key={pageKey(entry, index)}
            mode={index === pages.length - 1 ? "visible" : "hidden"}
          >
            <div className={LAYER_CLASS} onClickCapture={recordUse(index + 1)}>
              <OpenPage
                page={entry.page}
                nav={{
                  back: { label: under(index), onClick: () => dispatch({ type: "back" }) },
                  onClose,
                }}
                missing={state.revealMissed && index === pages.length - 1}
                active={active}
                conversationId={conversationId}
                dispatch={dispatch}
                onShowInThread={onShowInThread}
              />
            </div>
          </Activity>
        ))}
      </div>
    </div>
  );
}

export function ConversationSidebar({
  conversationId,
  state,
  dispatch,
  children,
}: {
  conversationId: string | null;
  state: ConversationSidebarState;
  dispatch: Dispatch<ConversationSidebarAction>;
  /** The thread: the panel opens over its right side. */
  children: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const desktop = useMediaQuery(LG_AND_UP);
  const panelRef = useRef<HTMLElement>(null);
  // The line "See in the thread" asked for, while the phone's sheet closes over the thread.
  const pendingReveal = useRef<ThreadItem | null>(null);
  const reveal = (item: ThreadItem) => {
    // Missed, the panel opens again on the call or the agent to say so.
    dispatch({ type: "revealed", item, found: revealThreadItem(item) });
  };
  const showInThread = (item: ThreadItem) => {
    if (desktop) {
      reveal(item);
      return;
    }
    // Revealed once the sheet has closed and the thread is interactive again.
    pendingReveal.current = item;
    dispatch({ type: "toggle" });
  };
  // The sheet unmounts when the viewport crosses to desktop, so its close never consumes the reveal.
  useEffect(() => {
    if (desktop) pendingReveal.current = null;
  }, [desktop]);
  const size = useContextPanelWidth(panelRef);

  // Desktop: the panel floats over the thread, which keeps the whole width so its scrollbar stays
  // outside the panel, and reserves the panel's room (`--chat-context-inset`, read by the module's
  // side padding). Closed, the panel keeps its width so nothing reflows mid-transition.
  const inset =
    desktop && state.expanded ? `calc(${size.width}px + ${SCROLLBAR_GUTTER})` : undefined;
  return (
    <div
      // The closed panel waits past the right edge: a focus in the thread must not scroll to it.
      className="relative flex min-h-0 min-w-0 flex-1 overflow-x-clip"
      style={{ ["--chat-context-inset" as string]: inset }}
    >
      {/* While the panel is resized, the thread's padding follows the pointer, not its transition.
          `isolate` keeps the thread's raised layers (a line's space name is `z-10`) under the panel. */}
      <div className={cn("isolate min-w-0 flex-1", size.dragging && "[&_*]:transition-none")}>
        {children}
      </div>
      {desktop ? (
        <aside
          ref={panelRef}
          id={CONVERSATION_CONTEXT_PANEL_ID}
          aria-label={t("context.label")}
          inert={!state.expanded}
          className={cn(
            "ease-surface absolute top-0 right-4 flex max-h-full flex-col transition-[opacity,translate]",
            // A file takes the whole height; any other content, its own.
            shownPage(state)?.kind === "file" && "bottom-0",
            state.expanded
              ? "duration-base translate-x-0 opacity-100"
              : "duration-fast pointer-events-none translate-x-6 opacity-0",
          )}
          style={{ width: size.width }}
        >
          <PanelResizeHandle
            controls={CONVERSATION_CONTEXT_PANEL_ID}
            label={t("context.resize")}
            width={size.width}
            min={size.min}
            max={size.max}
            clamp={size.clamp}
            onLive={size.setLive}
            onCommit={size.commit}
            onDraggingChange={size.setDragging}
          />
          <ConversationContext
            conversationId={conversationId}
            state={state}
            dispatch={dispatch}
            closable={false}
            onShowInThread={showInThread}
          />
        </aside>
      ) : (
        <Sheet
          open={state.expanded}
          onOpenChange={(open) => open !== state.expanded && dispatch({ type: "toggle" })}
          onOpenChangeComplete={(open) => {
            const item = pendingReveal.current;
            if (open || !item) return;
            pendingReveal.current = null;
            reveal(item);
          }}
        >
          <SheetContent
            id={CONVERSATION_CONTEXT_PANEL_ID}
            side="right"
            // The panel's header carries the one close control.
            showCloseButton={false}
            className="bg-canvas flex w-[min(92vw,36rem)] flex-col gap-0 p-0 sm:max-w-none"
            // The way back of the page it opens on, the last of the stack; the default on a tab.
            initialFocus={() => {
              const sheet = document.getElementById(CONVERSATION_CONTEXT_PANEL_ID);
              const ways = sheet?.querySelectorAll<HTMLElement>("[data-panel-back]");
              return ways?.[ways.length - 1] ?? true;
            }}
            // The revealed line takes the focus, not the toggle that opened the sheet.
            finalFocus={() => pendingReveal.current === null}
          >
            <SheetTitle className="sr-only">{t("context.label")}</SheetTitle>
            <ConversationContext
              conversationId={conversationId}
              state={state}
              dispatch={dispatch}
              closable
              onShowInThread={showInThread}
            />
          </SheetContent>
        </Sheet>
      )}
    </div>
  );
}
