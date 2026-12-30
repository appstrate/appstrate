// SPDX-License-Identifier: Apache-2.0

/**
 * Conversation list + the conversation's « … » menu. Plain React Query over
 * the session REST API (no assistant-ui thread-list runtime): the URL is the
 * single source of truth, selection just navigates. Mutations (rename/delete)
 * invalidate the list; the active conversation's first message invalidates it too
 * (see index.tsx) so a new conversation appears here with its server-derived title.
 *
 * Both pieces are mounted by the HOST SHELL, not by `ChatPage`: the list is the
 * chat's navigation (it sits in the shell sidebar, where Studio's nav sits) and
 * the open conversation's « … » sits in the shell header's actions. They read the
 * same two contexts `ChatPage` publishes, so the host renders both below its own
 * `ChatTransportProvider` / `SelectConversationProvider`, and they share the
 * thread's React Query key, so one request feeds all of it. A row and the header
 * open the same menu (`ConversationActionsMenu`): the trail shows the name, it does
 * not edit it.
 *
 * The list renders into the host's sidebar (a `SidebarProvider` must be above
 * it): it IS the chat's navigation, so it uses the same rows, groups and active
 * fill as Studio's, or the two products would not read as one app.
 */

import { useEffect, useRef, useState, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDownIcon,
  EllipsisIcon,
  LayersIcon,
  ListXIcon,
  MessagesSquareIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { AgentIcon } from "@appstrate/ui/transcript/agent-icon";
import { useNowTick } from "@appstrate/ui/use-now-tick";
import { Spinner } from "@appstrate/ui/components/spinner";
import { Button } from "@appstrate/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuLinkItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@appstrate/ui/components/popover";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@appstrate/ui/components/alert-dialog";
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarInput,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@appstrate/ui/components/sidebar";
import {
  useChatTransport,
  useSelectConversation,
  type AgentConversations,
  type ChatCan,
  type ChatTranslate,
  type ConversationContextViews,
  type RenameModal,
  type RenderSpaces,
} from "./runtime-context.ts";
import {
  renameSession,
  deleteSession,
  dropSessionFromLists,
  orgSessionsQueryKey,
  sessionQueryKey,
  spacesOfConversation,
  type ListedConversation,
} from "./sessions.ts";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@appstrate/ui/components/collapsible";
import { readCollapsedGroups, setGroupFolded } from "./collapsed-groups.ts";
import { ConversationGroupSkeleton } from "./conversation-skeleton.tsx";
import { SESSION_GROUP_LABEL_KEY, groupByDate, type SessionGroupKey } from "./session-groups.ts";
import {
  NEW_CONVERSATION_CLASS,
  NEW_CONVERSATION_ICON_CLASS,
  SEARCH_TOGGLE_CLASS,
  NOTE_TEXT_CLASS,
  READING_TEXT_DENSE_CLASS,
  SEARCH_INPUT_CLASS,
} from "./phone-text.ts";
import { useSessions } from "./use-sessions.ts";

const SEARCH_DEBOUNCE_MS = 250;
const SEARCH_MAX_LENGTH = 200;

/** The folded date groups: read once on mount, written through on each toggle. */
function useCollapsedGroups() {
  const [collapsed, setCollapsed] = useState(readCollapsedGroups);
  const setFolded = (key: SessionGroupKey, folded: boolean) => {
    const next = setGroupFolded(collapsed, key, folded);
    setCollapsed(next);
  };
  return [collapsed, setFolded] as const;
}

/** The trimmed search term, settled `delay` ms after the last keystroke (cleared at once). */
function useDebouncedTerm(input: string, delay: number): string {
  const term = input.trim();
  const [settled, setSettled] = useState(term);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(term), delay);
    return () => clearTimeout(timer);
  }, [term, delay]);
  return term === "" ? "" : settled;
}

/**
 * The chat's navigation, in the host shell's sidebar vocabulary (same groups,
 * rows and active fill as Studio's nav — the two products must read as one
 * app). "Nouvelle conversation" sits ABOVE the group rather than as a discreet
 * "+" beside its label: it is the primary action of the surface, and it is the
 * only row that survives the icon rail, where the conversations themselves
 * cannot be shown.
 *
 * Every row is one line, for a writer as for a reader: the title (after its agent's
 * icon, for a conversation with one), then one block on the right — the tiles of the
 * spaces the conversation touched (their names in `title`, and in the row's « … »),
 * then its status when it has one (generating, unread); the « … » takes the whole
 * block's place on hover.
 * The date is the group's (« Aujourd'hui », …), not the row's.
 *
 * A conversation whose reply arrived while the user was elsewhere reads as
 * unread until it is opened; `activeId` is never counted, since looking at it
 * IS reading it.
 *
 * `t` and `can` arrive as props, not from `useChatHost()`: the
 * shell mounts this list outside `ChatPage`, where the host bag is published.
 */
export function ChatConversationList({
  activeId,
  t,
  can,
  renderSpaces,
  contextViews,
  agentConversations,
  RenameModal,
}: {
  activeId: string | null;
  t: ChatTranslate;
  can: ChatCan;
  /** Names spaces: every row shows the tiles of the spaces its conversation touched. */
  renderSpaces: RenderSpaces;
  /** The host's context panel, which a row's « … » opens the conversation on. */
  contextViews?: ConversationContextViews;
  agentConversations: AgentConversations;
  RenameModal: RenameModal;
}) {
  const select = useSelectConversation();
  const [input, setInput] = useState("");
  // The search is a magnifier beside "New conversation" that unfolds the field below the row.
  const [searchOpen, setSearchOpen] = useState(false);
  const searchField = useRef<HTMLInputElement>(null);
  const term = useDebouncedTerm(input, SEARCH_DEBOUNCE_MS);
  const searching = term !== "";
  // The plain list always runs (same key as the nav badge): it decides whether
  // there is anything to search, and it is what the term falls back to.
  const base = useSessions();
  const found = useSessions(undefined, term);
  const {
    data: sessions,
    isLoading,
    isError,
    refetch,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
  } = searching ? found : base;
  const now = useNowTick();
  const list = sessions ?? [];
  const [collapsedGroups, setFolded] = useCollapsedGroups();
  const groups = searching ? [] : groupByDate(list, (s) => s.updatedAt, new Date(now));
  // Starting a conversation is a write, as are rename and delete; a reader also gets its own empty copy.
  const canWrite = can("chat:write");
  const hasAny = (base.data?.length ?? 0) > 0;
  // Shown while the list loads too, as most lists have rows: the rows must not move down on load.
  const showSearch = base.isLoading || hasAny || input !== "";
  // Gone once the field shows: it carries its own magnifier.
  const showSearchToggle = showSearch && !searchOpen;

  const row = (s: ListedConversation) => (
    <ConversationRow
      key={s.id}
      session={s}
      active={s.id === activeId}
      unread={s.unread && s.id !== activeId}
      t={t}
      canWrite={canWrite}
      renderSpaces={renderSpaces}
      contextViews={contextViews}
      agentConversations={agentConversations}
      RenameModal={RenameModal}
    />
  );
  return (
    <>
      {/* Starting a conversation is a write: a reader gets the magnifier alone. */}
      {(canWrite || showSearchToggle) && (
        <SidebarGroup className="pb-0">
          <SidebarMenu>
            <SidebarMenuItem>
              {canWrite && (
                <SidebarMenuButton
                  onClick={() => select?.(null)}
                  tooltip={t("threads.new")}
                  // The room kept for the magnifier gives way, animated, while the field is open.
                  className={cn(
                    NEW_CONVERSATION_CLASS,
                    !showSearchToggle && "desktop-pointer:pr-2 pr-2",
                  )}
                >
                  {/* A phone's row has its icon in a round tile, as the rows below it have theirs. */}
                  <span className={NEW_CONVERSATION_ICON_CLASS}>
                    <PlusIcon />
                  </span>
                  <span>{t("threads.new")}</span>
                </SidebarMenuButton>
              )}
              {showSearchToggle && (
                <button
                  type="button"
                  aria-label={t("threads.search.open")}
                  data-testid="chat-search-toggle"
                  onClick={() => {
                    // The field is hidden until this state lands: commit it now so the focus stays
                    // inside the tap, the only place iOS opens the keyboard from.
                    flushSync(() => setSearchOpen(true));
                    searchField.current?.focus();
                  }}
                  className={cn(
                    SEARCH_TOGGLE_CLASS,
                    canWrite ? "absolute top-0 right-0" : "ml-auto",
                  )}
                >
                  <SearchIcon />
                </button>
              )}
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
      )}
      {showSearch && searchOpen && (
        <div className="relative mx-2 mt-2 mb-1 group-data-[collapsible=icon]:hidden">
          <SearchIcon className="text-sidebar-foreground/50 desktop-pointer:left-2 desktop-pointer:size-3.5 pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2" />
          <SidebarInput
            ref={searchField}
            type="search"
            value={input}
            maxLength={SEARCH_MAX_LENGTH}
            placeholder={t("threads.search.placeholder")}
            aria-label={t("threads.search.placeholder")}
            onChange={(event) => setInput(event.target.value)}
            // An empty field folds back into its magnifier.
            onBlur={() => input === "" && setSearchOpen(false)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && input !== "") {
                event.preventDefault();
                setInput("");
              }
            }}
            className={SEARCH_INPUT_CLASS}
          />
          <button
            type="button"
            aria-label={t(input !== "" ? "threads.search.clear" : "threads.search.close")}
            title={t(input !== "" ? "threads.search.clear" : "threads.search.close")}
            data-testid="chat-search-clear"
            onClick={() => {
              setInput("");
              setSearchOpen(false);
            }}
            className="text-sidebar-foreground/70 hover:text-sidebar-foreground desktop-pointer:right-1.5 desktop-pointer:p-0.5 absolute top-1/2 right-0.5 -translate-y-1/2 rounded-md p-3.5"
          >
            <XIcon className="desktop-pointer:size-3.5 size-4" />
          </button>
        </div>
      )}
      <SidebarGroup
        className={cn("min-h-0 flex-1 group-data-[collapsible=icon]:hidden", showSearch && "pt-0")}
      >
        {(searching || (!isLoading && groups.length === 0)) && (
          <SidebarGroupLabel className={NOTE_TEXT_CLASS}>
            {t(searching ? "threads.results" : "threads.title")}
          </SidebarGroupLabel>
        )}
        {/* Grows only with rows to scroll: an empty list must not push its
            empty state to the bottom of the sidebar. The negative margins
            stretch the scroll box over the group's padding to the sidebar's
            edges, as Studio's nav scrolls; `w-auto` lets `-mr-2` widen it.
            `scroll-fade-y` fades the edge that hides rows, as the dashboard's
            agent row does sideways. */}
        <SidebarMenu
          className={
            list.length > 0 || isLoading
              ? "scroll-fade-y -mr-2 -mb-2 min-h-0 w-auto flex-1 overflow-y-auto pr-2 pb-2"
              : undefined
          }
        >
          {isLoading && <ConversationGroupSkeleton dated={!searching} />}
          {searching
            ? list.map(row)
            : groups.map((group) => {
                const folded = collapsedGroups.has(group.key);
                const active = folded ? group.rows.find((s) => s.id === activeId) : undefined;
                return (
                  <Collapsible
                    key={group.key}
                    render={<li className="flex flex-col gap-1" />}
                    open={!folded}
                    onOpenChange={(open) => setFolded(group.key, !open)}
                  >
                    <SidebarGroupLabel
                      render={<CollapsibleTrigger />}
                      className="group/label desktop-pointer:hover:bg-sidebar-accent desktop-pointer:hover:text-sidebar-accent-foreground desktop-pointer:h-6 desktop-pointer:text-[11px] mt-1 h-10 justify-start gap-1 px-2 text-left text-sm [&>svg]:size-3"
                    >
                      {t(SESSION_GROUP_LABEL_KEY[group.key])}
                      <ChevronDownIcon
                        aria-hidden
                        className="-rotate-90 transition-transform group-data-panel-open/label:rotate-0"
                      />
                    </SidebarGroupLabel>
                    <CollapsibleContent render={<ul className="flex flex-col gap-1" />}>
                      {group.rows.map(row)}
                    </CollapsibleContent>
                    {/* A folded group still shows the open conversation, alone under its heading. */}
                    {active && <ul className="flex flex-col gap-1">{row(active)}</ul>}
                  </Collapsible>
                );
              })}
          {/* A plain button, not a menu row: a menu row closes the phone's
              drawer, and loading more must leave it open on the list. */}
          {hasNextPage && (
            <SidebarMenuItem>
              <button
                type="button"
                disabled={isFetchingNextPage}
                onClick={() => void fetchNextPage()}
                className="text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-sidebar-ring flex h-7 w-full items-center rounded-md px-2 text-left text-base outline-none focus-visible:ring-2 disabled:opacity-50 md:text-xs"
              >
                {isFetchingNextPage && <Spinner className="mr-1.5 size-3" />}
                {t("threads.showMore")}
              </button>
            </SidebarMenuItem>
          )}
        </SidebarMenu>
        {isError && list.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-2 py-6 text-center">
            <p className={`text-sidebar-foreground/70 ${READING_TEXT_DENSE_CLASS}`}>
              {t("threads.error")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
              {t("common:btn.retry")}
            </Button>
          </div>
        )}
        {!isLoading && !isError && list.length === 0 && searching && (
          <p
            className={`text-sidebar-foreground/70 px-2 py-6 text-center ${READING_TEXT_DENSE_CLASS}`}
          >
            {t("threads.noResults")}
          </p>
        )}
        {!isLoading && !isError && list.length === 0 && !searching && (
          <div className="flex flex-col items-center gap-2 px-2 py-6 text-center">
            <MessagesSquareIcon className="text-sidebar-foreground/50 size-6" />
            <p className={`text-sidebar-foreground/70 ${READING_TEXT_DENSE_CLASS}`}>
              {t(canWrite ? "threads.empty" : "threads.emptyReadOnly")}
            </p>
          </div>
        )}
      </SidebarGroup>
    </>
  );
}

function ConversationRow({
  session,
  active,
  unread,
  t,
  canWrite,
  renderSpaces,
  contextViews,
  agentConversations,
  RenameModal,
}: {
  session: ListedConversation;
  active: boolean;
  unread: boolean;
  t: ChatTranslate;
  canWrite: boolean;
  renderSpaces: RenderSpaces;
  contextViews?: ConversationContextViews;
  agentConversations: AgentConversations;
  RenameModal: RenameModal;
}) {
  const select = useSelectConversation();
  const agentRow = session.object === "agent_conversation" ? session : null;
  const agent = agentRow?.agent;
  const title = nameOfConversation(session, agentConversations, t);
  const actions = {
    canWrite,
    contextViews: agentRow ? undefined : contextViews,
    runLink: agentRow && agentConversations.runLink(agentRow),
  };
  const spaceIds = spacesOfConversation(session);
  const activeRuns = session.object === "chat_session" ? session.active_runs : 0;

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        onClick={() => select?.(session.id)}
        size="lg"
        // One line: a thumb's 48px on touch, Studio's 32px rows under a mouse. On touch the « … » is
        // always there, at the right of the row: the padding keeps the row clear of it.
        // The host's space tiles ring themselves in `--tile-ring`: the row's background in each
        // of its states.
        className={cn(
          "desktop-pointer:h-8 desktop-pointer:pr-2 pr-11",
          "[--tile-ring:var(--sidebar)] hover:[--tile-ring:var(--sidebar-accent)] active:[--tile-ring:var(--sidebar-accent)] data-[active=true]:[--tile-ring:var(--sidebar-accent)]",
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {agent && (
            <AgentIcon
              agent={
                agent.packageId === null ? undefined : { ...agent, packageId: agent.packageId }
              }
              // The name beside it says which.
              label=""
              className="desktop-pointer:size-4 size-5"
            />
          )}
          <span
            className={cn(
              "block min-w-0 flex-1 truncate text-left leading-4 max-md:text-base max-md:leading-5",
              unread && "font-semibold",
            )}
          >
            {title}
          </span>
          {/* The right side, one block: the tiles of the spaces it touched, then its status when
              it has one (generating, else the agents that go; unread). Under a mouse the « … » takes the place of the whole
              block on hover, on focus and while its popup is open, so the block is at least as
              wide as the « … ». */}
          <span
            data-testid="chat-session-trailing"
            className="desktop-pointer:min-w-6 desktop-pointer:group-hover/menu-item:opacity-0 desktop-pointer:group-focus-within/menu-item:opacity-0 desktop-pointer:group-has-[[data-popup-open]]/menu-item:opacity-0 flex shrink-0 items-center justify-end gap-2 transition-opacity"
          >
            {spaceIds.length > 0 && (
              <span data-testid="chat-session-space-tiles" className="flex items-center">
                {renderSpaces(spaceIds, { tilesOnly: true })}
              </span>
            )}
            {session.generating ? (
              <Spinner
                data-testid="chat-session-status"
                className="text-sidebar-foreground/70 size-3.5"
                aria-label={t("threads.generating")}
              />
            ) : (
              <>
                {activeRuns > 0 && (
                  <span
                    data-testid="chat-session-agents"
                    role="img"
                    className="text-primary flex items-center gap-0.5 text-xs font-medium tabular-nums"
                    aria-label={t("agentsBand.running", { count: activeRuns })}
                    title={t("agentsBand.running", { count: activeRuns })}
                  >
                    <LayersIcon aria-hidden className="size-3.5" />
                    {activeRuns}
                  </span>
                )}
                {unread && (
                  <span
                    data-testid="chat-session-status"
                    className="bg-primary size-2 rounded-full"
                    aria-label={t("threads.unread")}
                    title={t("threads.unread")}
                  />
                )}
              </>
            )}
          </span>
        </span>
      </SidebarMenuButton>
      {/* One « … », the same items on every format: always there and a thumb's size on touch,
          revealed by hover or focus under a mouse. */}
      <ConversationActionsMenu
        session={session}
        title={title}
        active={active}
        t={t}
        renderSpaces={renderSpaces}
        RenameModal={RenameModal}
        {...actions}
      >
        <button
          type="button"
          aria-label={t(
            hasConversationActions(actions)
              ? "threads.actions.openFor"
              : "threads.actions.spacesFor",
            { title },
          )}
          className="text-sidebar-foreground/70 active:bg-sidebar-accent desktop-pointer:top-1 desktop-pointer:right-2 desktop-pointer:size-6 desktop-pointer:opacity-0 desktop-pointer:group-hover/menu-item:opacity-100 desktop-pointer:group-focus-within/menu-item:opacity-100 desktop-pointer:data-popup-open:opacity-100 desktop-pointer:hover:bg-sidebar-border desktop-pointer:hover:text-sidebar-foreground absolute top-0 right-0 flex h-12 w-11 items-center justify-center rounded-md transition-opacity"
        >
          <EllipsisIcon className="desktop-pointer:size-3.5 size-5" />
        </button>
      </ConversationActionsMenu>
    </SidebarMenuItem>
  );
}

/** What a conversation goes by, in its row, its menu and its dialogs. */
const nameOfConversation = (
  session: ListedConversation,
  { nameOf }: AgentConversations,
  t: ChatTranslate,
) =>
  session.object === "agent_conversation" ? nameOf(session) : (session.title ?? t("threads.new"));

/**
 * The width of a conversation's « … » from `md` up: wide enough for its items, bounded so that
 * many spaces truncate their names instead of widening it. Below `md` it is a sheet, full width.
 */
const MENU_WIDTH_CLASS = "min-w-40 md:max-w-64";

/** The classes of the element holding a conversation's spaces, in a menu's label or a popover. */
const CONVERSATION_SPACES_CLASS = cn(
  "text-muted-foreground flex min-w-0 flex-col items-start gap-1 font-normal [--tile-ring:var(--popover)] max-md:[--tile-ring:var(--background)]",
  NOTE_TEXT_CLASS,
);

/** The spaces a conversation reaches, each named on its own line; the caller wraps them. */
function ConversationSpaces({
  session,
  t,
  renderSpaces,
}: {
  session: ListedConversation;
  t: ChatTranslate;
  renderSpaces: RenderSpaces;
}) {
  // A row shows their tiles alone, and a touch has no hover to read their `title`: here every one
  // is named, none counted away.
  const spaceIds = spacesOfConversation(session);
  if (spaceIds.length === 0) return t("common:overview.title");
  return spaceIds.map((id) => (
    <span key={id} className="flex min-w-0">
      {renderSpaces([id])}
    </span>
  ));
}

/** What a conversation's « … » offers. */
interface ConversationActions {
  /** Renaming and deleting are writes: a reader's menu holds the rest alone. */
  canWrite: boolean;
  /** The host's context panel, which the menu opens on one of its views. */
  contextViews?: ConversationContextViews;
  /** The host's link to the runs of a conversation with an agent. */
  runLink?: ReactElement | null;
}

/** Whether a conversation's « … » holds actions, or names its spaces alone. */
const hasConversationActions = ({ canWrite, contextViews, runLink }: ConversationActions) =>
  canWrite || !!runLink || (contextViews?.views.length ?? 0) > 0;

/** What deleting says: a conversation with an agent leaves the chat, its runs do not. */
const DELETE_WORDS = {
  chat_session: {
    action: "common:btn.delete",
    title: "threads.delete.title",
    description: "threads.delete.description",
    error: "threads.delete.error",
    Icon: Trash2Icon,
  },
  agent_conversation: {
    action: "agentConversation.remove.action",
    title: "agentConversation.remove.title",
    description: "agentConversation.remove.description",
    error: "agentConversation.remove.error",
    Icon: ListXIcon,
  },
} as const;

/**
 * A conversation's « … »: the spaces it reaches, then the host's context views (each opens the
 * conversation with the panel on it) or its link to the runs, then for a writer « Renommer » and
 * « Supprimer » (« Retirer du chat » for one with an agent), for a row
 * and for the open conversation in the host's header alike. With no action, it opens a popover
 * with the spaces alone. `children` is the trigger. Below `md` the menu is a panel from the bottom,
 * titled by the conversation. Deleting the `active` conversation leaves it for a new one. Its width
 * is bounded: many spaces truncate their names rather than widen it.
 */
function ConversationActionsMenu({
  session,
  title,
  active,
  t,
  renderSpaces,
  RenameModal,
  children,
  ...actions
}: ConversationActions & {
  session: ListedConversation;
  title: string;
  active: boolean;
  t: ChatTranslate;
  renderSpaces: RenderSpaces;
  RenameModal: RenameModal;
  children: ReactElement;
}) {
  const { canWrite, contextViews, runLink } = actions;
  const words = DELETE_WORDS[session.object];
  const transport = useChatTransport();
  const select = useSelectConversation();
  const queryClient = useQueryClient();
  const [renaming, setRenaming] = useState(false);
  const rename = useMutation({
    mutationFn: (next: string) => renameSession(transport!, session.id, next),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: orgSessionsQueryKey(transport!.orgId) }),
        queryClient.invalidateQueries({ queryKey: sessionQueryKey(transport!.orgId, session.id) }),
      ]),
  });
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  // Closing the confirmation hands the focus back to the menu's trigger. A trigger gone with
  // its deleted conversation takes nothing: the next conversation's composer keeps its autofocus.
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const restoreDialogFocus = () => (menuTrigger.current?.isConnected ? menuTrigger.current : false);

  // The dialog stays open while the delete is in flight and on failure (it says
  // so); it closes only once the conversation is gone.
  const onDelete = async () => {
    if (!transport) return;
    setDeleting(true);
    setDeleteFailed(false);
    try {
      await deleteSession(transport, session.id);
    } catch {
      // Not a `useMutation`, so the app's mutation cache does not toast it: say it in the dialog.
      setDeleteFailed(true);
      setDeleting(false);
      return;
    }
    setConfirmingDelete(false);
    setDeleting(false);
    await dropSessionFromLists(queryClient, transport.orgId, session.id);
    if (active) select?.(null);
  };

  return (
    <>
      {hasConversationActions(actions) ? (
        <DropdownMenu>
          <DropdownMenuTrigger ref={menuTrigger} render={children} />
          <DropdownMenuContent align="end" className={MENU_WIDTH_CLASS} sheetTitle={title}>
            <DropdownMenuLabel data-testid="chat-menu-spaces" className={CONVERSATION_SPACES_CLASS}>
              <ConversationSpaces session={session} t={t} renderSpaces={renderSpaces} />
            </DropdownMenuLabel>
            {contextViews?.views.map(({ id, label, Icon }) => (
              <DropdownMenuItem
                key={id}
                data-testid={`chat-menu-view-${id}`}
                onClick={() => contextViews.open(session.id, id)}
              >
                <Icon />
                {label}
              </DropdownMenuItem>
            ))}
            {runLink && (
              <DropdownMenuLinkItem data-testid="chat-menu-runs" render={runLink}>
                <PlayIcon />
                {t("agentConversation.openInRuns")}
              </DropdownMenuLinkItem>
            )}
            {canWrite && (
              <>
                {hasConversationActions({ ...actions, canWrite: false }) && (
                  <DropdownMenuSeparator />
                )}
                <DropdownMenuItem onClick={() => setRenaming(true)}>
                  <PencilIcon />
                  {t("common:btn.rename")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => {
                    setDeleteFailed(false);
                    setConfirmingDelete(true);
                  }}
                >
                  <words.Icon />
                  {t(words.action)}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        // No action: a menu would be empty for assistive tech, so the spaces open in a popover
        // (a panel from the bottom on a phone, as the menu's).
        <Popover>
          <PopoverTrigger render={children} />
          <PopoverContent align="end" className={cn("w-auto p-2", MENU_WIDTH_CLASS)}>
            <div
              data-testid="chat-menu-spaces"
              className={cn(CONVERSATION_SPACES_CLASS, "px-2 py-1.5")}
            >
              <ConversationSpaces session={session} t={t} renderSpaces={renderSpaces} />
            </div>
          </PopoverContent>
        </Popover>
      )}
      {canWrite && (
        <AlertDialog
          open={confirmingDelete}
          onOpenChange={(open) => !deleting && setConfirmingDelete(open)}
        >
          <AlertDialogContent data-testid="chat-delete-confirm" finalFocus={restoreDialogFocus}>
            <AlertDialogHeader>
              <AlertDialogTitle>{t(words.title)}</AlertDialogTitle>
              <AlertDialogDescription>{t(words.description, { title })}</AlertDialogDescription>
            </AlertDialogHeader>
            {deleteFailed && (
              <p role="alert" className="text-destructive text-sm">
                {t(words.error)}
              </p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deleting}>{t("common:btn.cancel")}</AlertDialogCancel>
              <Button
                type="button"
                variant="destructive"
                disabled={deleting}
                onClick={() => void onDelete()}
              >
                {deleting && <Spinner className="mr-1.5 size-3.5" />}
                {t(words.action)}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {canWrite && (
        <RenameModal
          open={renaming}
          onClose={() => setRenaming(false)}
          title={t("threads.renameDialog.title")}
          value={session.title ?? ""}
          placeholder={session.object === "agent_conversation" ? title : t("threads.new")}
          maxLength={200}
          onSave={rename.mutateAsync}
        />
      )}
    </>
  );
}

/**
 * The open conversation's « … » in the host's header, on every format: the same menu as its row, but
 * for the link to its runs, which the header has beside it. A reader gets it too, without renaming
 * and deleting (writes).
 */
export function ChatConversationMenu({
  session,
  t,
  can,
  renderSpaces,
  contextViews,
  agentConversations,
  RenameModal,
}: {
  session: ListedConversation;
  t: ChatTranslate;
  can: ChatCan;
  renderSpaces: RenderSpaces;
  /** The host's context panel, which the menu opens on one of its views. */
  contextViews?: ConversationContextViews;
  agentConversations: AgentConversations;
  RenameModal: RenameModal;
}) {
  const actions = { canWrite: can("chat:write"), contextViews };
  // Named after what it opens: with no action, it lists the spaces alone.
  const label = t(
    hasConversationActions(actions) ? "threads.actions.conversation" : "threads.actions.spaces",
  );
  return (
    <ConversationActionsMenu
      key={session.id}
      session={session}
      title={nameOfConversation(session, agentConversations, t)}
      active
      t={t}
      renderSpaces={renderSpaces}
      RenameModal={RenameModal}
      {...actions}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        title={label}
        data-testid="chat-conversation-menu"
      >
        <EllipsisIcon className="size-4" />
      </Button>
    </ConversationActionsMenu>
  );
}
