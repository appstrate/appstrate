// SPDX-License-Identifier: Apache-2.0

// Shell wrapper for the chat module page — the UI itself lives in the
// module package (`@appstrate/module-chat/ui`); this wrapper is the ONLY place
// the shell imports the module, and it injects everything the module needs:
// scoping headers, navigation, the file services (preview, authenticated
// download, authenticated image preview, staged upload) and the translator.
// Lazy-loaded behind `features.chat`. The shell around it is the app's layout,
// shared with Studio and kept mounted across a product switch; the chat's own
// part of it, the conversation list, is `chat-sidebar.tsx` (the only other
// importer of the module's UI). The page publishes the trail (`ChatTitleCrumb`): it is
// mounted on every format, while the list sits in a drawer unmounted on a phone.

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  ChatConversationMenu,
  ChatPage,
  ChatTransportProvider,
  ConversationNotFound,
  SelectConversationProvider,
  type AttachTarget,
  type NewMessage,
  type OpenFile,
  type OpenThreadItem,
  type ReplyTrace,
} from "@appstrate/module-chat/ui";
import { bindChatPreferencesUser } from "@appstrate/module-chat/preferences";
import {
  spacesOfConversation,
  useActiveSessionRead,
  type AgentConversationRow,
} from "@appstrate/module-chat/unread";
import type { EnrichedRun } from "@appstrate/shared-types";
import { useAppConfig } from "../../hooks/use-app-config";
import { useAuth } from "../../hooks/use-auth";
import { useInAppLinks } from "../../hooks/use-in-app-links";
import { useFirstName } from "../../hooks/use-first-name";
import { useFileImageSrc } from "../../hooks/use-files";
import { useReachableSpaceLink } from "../../hooks/use-can-reach";
import { useChatPath, useOrgPath, useStudioPath, useStudioSpace } from "../../hooks/use-scope";
import { useReachablePackageLink } from "../../hooks/use-sheet-opens";
import { ALL_SPACES, chatAgentRest, runRest, startAgentOf, startRunOf } from "../../lib/addresses";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { NotFoundPage } from "../../components/route-gate";
import { RenameModal } from "../../components/rename-modal";
import { ResourceErrorState } from "../../components/page-states";
import { ChatConversationSkeleton } from "../../components/loading-skeletons";
import { formatBytes } from "../../lib/format-bytes";
import { useViewAs } from "../../stores/view-as-store";
import { useUploadInSpace } from "../../hooks/use-upload";
import {
  INITIAL_CONVERSATION_SIDEBAR_STATE,
  conversationSidebarReducer,
  heldLocalUrl,
  readContextTab,
  shownReply,
  threadItemPage,
  type ConversationSidebarTab,
} from "./conversation-sidebar-state";
import { useConversationContextViews } from "./use-conversation-tabs";
import { ConversationContextToggle, ConversationSidebar } from "./conversation-sidebar";
import { ShellHeaderActions } from "../../components/shell-header-slots";
import { AgentConversation } from "./agent-conversation";
import { AgentConversationStart, AgentConversationWith } from "./agent-conversation-start";
import { ChatTitleCrumb } from "./chat-title-crumb";
import { RunningAgentsBand } from "./running-agents-band";
import { ProposalCard } from "./proposal-card";
import { renderSpaces } from "./render-spaces";
import {
  useAgentConversations,
  useConversationAgentName,
  type OpenAgentConversation,
} from "./use-agent-conversations";
import { useConversationScope } from "./use-conversation-scope";
import { useReplyFiles } from "./use-conversation-lists";
import { useNewConversation } from "./use-new-conversation";
import { useRecipientChoice } from "./use-recipient-choice";
import {
  useChatActingSpaceIds,
  useChatCan,
  useChatTransport,
  useChatTranslate,
} from "./use-chat-runtime";
import { useOwnPersonalSpaceId, useSpaceLabelOf } from "../../hooks/use-spaces";
import { readChatDraft } from "../../lib/creation-handoff";
import { useModelConfigs } from "../../hooks/use-model-configs";
import { useModelProviderCredentials } from "../../hooks/use-model-provider-credentials";
import { pickerCredentials } from "../../lib/model-picker";
import { refreshPackageLists } from "../../hooks/use-mutations";
import {
  useAssistantAccess,
  useAssistantModel,
  useDeleteAssistantMemory,
} from "../../hooks/use-assistant";

export function ChatModulePage() {
  // The composer's preferences are per user: bind them before the composer paints.
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const firstName = useFirstName();
  const { modelCompaction } = useAppConfig().features;
  useLayoutEffect(() => bindChatPreferencesUser(userId), [userId]);
  // Conversation id lives in the URL (`/o/:org/s/:space/chat/:conversationId`) so a refresh or
  // deep-link restores the open conversation. `replace` keeps message/title
  // updates out of the back-history.
  const { conversationId } = useParams<{ conversationId?: string }>();
  const navigate = useNavigate();
  const followLink = useInAppLinks();
  const chat = useChatPath();
  const studio = useStudioPath();
  // Context starts closed on every viewport. Selecting a context tab or opening
  // something of the thread expands it through the reducer's single action path.
  const [sidebarState, dispatchSidebar] = useReducer(
    conversationSidebarReducer,
    INITIAL_CONVERSATION_SIDEBAR_STATE,
  );
  const location = useLocation();
  const here = location.pathname + location.search;
  // A conversation picked in the shell's list arrives as a URL change only (the
  // list lives in the layout, above this page): reset the panel the same way
  // the page's own selection does.
  const [shownConversationId, setShownConversationId] = useState(conversationId);
  if (shownConversationId !== conversationId) {
    setShownConversationId(conversationId);
    dispatchSidebar({ type: "conversation-change" });
  }
  // A row's « … » in the shell's list opens its conversation with the panel on a tab, handed over
  // in the navigation's state: applied once per history entry, then dropped from it, so a reload
  // does not open the panel again.
  const requestedTab = readContextTab(location.state);
  const [contextTabEntry, setContextTabEntry] = useState<string | null>(null);
  if (requestedTab && contextTabEntry !== location.key) {
    setContextTabEntry(location.key);
    dispatchSidebar({ type: "select-tab", tab: requestedTab });
  }
  useEffect(() => {
    if (requestedTab) navigate(location.pathname, { replace: true, state: null });
  }, [requestedTab, navigate, location.pathname]);
  // The open conversation's « … » in the header opens the panel on a tab in place.
  const selectContextTab = useCallback(
    (_conversationId: string, tab: ConversationSidebarTab) =>
      dispatchSidebar({ type: "select-tab", tab }),
    [],
  );
  const contextViews = useConversationContextViews(selectContextTab);
  // The same namespace's `t` is injected into the module, so the shell AROUND
  // the answers speaks the same language too — labels and aria-labels alike.
  const transport = useChatTransport();
  const translate = useChatTranslate();
  // A conversation with an agent draws its runs' words: one still to load would suspend the page.
  const { t, i18n } = useTranslation(["common", "agents", "settings"]);
  // A conversation outside the address's scope is not found, unless it left it while open: it then
  // follows to « Tous les espaces » (`useConversationScope`).
  const space = useStudioSpace();
  const { session, error: conversationError } = useActiveSessionRead(
    transport,
    conversationId ?? "",
    !!conversationId,
  );
  // What a conversation with an agent is about to start from, a run or the agent alone: nothing is
  // stored of it yet.
  const startRun = conversationId ? null : startRunOf(location.search);
  const startAgent =
    conversationId || startRun || !space ? null : startAgentOf(location.search, space);
  const startKey = startRun ?? (startAgent && `${startAgent.packageId} ${startAgent.spaceId}`);
  const { assistantId, started, setStarted, carried, writeTo } = useNewConversation(
    startKey !== null,
  );
  // The one with an agent last on screen, until it is read: just stored, or out of the loaded list
  // and to be read by itself.
  const [held, setHeld] = useState<AgentConversationRow | null>(null);
  if (session?.object === "agent_conversation" && session !== held) setHeld(session);
  // Read as the new conversation ends: nothing keeps it after.
  const stored = Object.values(started).find(({ id }) => id === conversationId);
  if (stored && stored.runId !== null && !session && stored !== held) setHeld(stored);
  const unstored = startKey ? started[startKey] : undefined;
  const conversation =
    session === undefined
      ? (unstored ?? (conversationId && held?.id === conversationId ? held : undefined))
      : session;
  // Stored by a first message whose answer never came: the list alone says so.
  const listed = useActiveSessionRead(transport, unstored?.id ?? "", false).session;
  useEffect(() => {
    if (listed) navigate(chat(listed.id), { replace: true });
  }, [listed, navigate, chat]);
  const onStart = useCallback(
    (starting: OpenAgentConversation) => {
      if (startKey) setStarted((others) => ({ ...others, [startKey]: starting }));
    },
    [startKey, setStarted],
  );
  const withAssistant = conversation?.object === "chat_session" ? conversation : null;
  // The agents it launched outlive its turns: what says they go stands on the composer. Memoised,
  // as the thread is (`ChatPageProps.composerBand`).
  const activeRuns = withAssistant?.active_runs ?? 0;
  const runningAgents = useMemo(
    () =>
      conversationId && activeRuns > 0 ? (
        <RunningAgentsBand
          key={conversationId}
          conversationId={conversationId}
          count={activeRuns}
          dispatch={dispatchSidebar}
        />
      ) : null,
    [conversationId, activeRuns],
  );
  // Until it is read, a conversation opened cold waits above the thread: its spaces say whether it is
  // in scope, and its kind what to draw.
  const { outcome: scopeOutcome, markStarted } = useConversationScope(
    conversationId,
    conversation && spacesOfConversation(conversation),
    space,
  );
  useEffect(() => {
    if (scopeOutcome === "toAll" && conversationId) {
      navigate(chat(conversationId, ALL_SPACES), { replace: true, state: location.state });
    }
  }, [scopeOutcome, conversationId, navigate, chat, location.state]);
  // A conversation started or picked here is seen in scope before its row is read.
  const onConversationChange = useCallback(
    (id: string | null) => {
      dispatchSidebar({ type: "conversation-change" });
      if (id) markStarted(id);
      navigate(id ? chat(id) : chat(), { replace: true });
    },
    [navigate, chat, markStarted],
  );
  // Its first message was accepted, as `run`: its own address takes the place of the one it started
  // at, unless its reader left. That one then starts another.
  const onStored = (key: string, stored: OpenAgentConversation, run: EnrichedRun) => {
    const at = window.location;
    if (at.pathname + at.search !== here) {
      setStarted(({ [key]: _stored, ...others }) => others);
      return;
    }
    const { id: runId, runNumber } = run;
    setStarted((others) => ({ ...others, [key]: { ...stored, runId, runNumber } }));
    navigate(chat(stored.id), { replace: true });
  };
  const chooseRecipient = (
    agent: { packageId: string; spaceId: string } | null,
    message: NewMessage,
  ) => {
    const to =
      agent && space ? studio(chatAgentRest(agent.packageId, agent.spaceId, space)) : chat();
    if (to === here) return;
    dispatchSidebar({ type: "conversation-change" });
    writeTo(to, message);
  };
  const { lineFor, step: recipientStep } = useRecipientChoice({
    enabled: !conversationId && !startRun,
    arrived: carried !== null,
    onChoose: chooseRecipient,
  });
  const newMessage = useMemo<NewMessage>(
    () => carried ?? { text: readChatDraft(location.state) ?? "", files: [] },
    [carried, location.state],
  );
  const agentConversations = useAgentConversations();
  const agentName = useConversationAgentName();
  // What the chat may do is judged over the spaces it acts in, not the working one.
  const can = useChatCan();
  // A call's grant is judged in the space the call acted in.
  const canIn = useRowSpaceGrants();
  const actingSpaceIds = useChatActingSpaceIds();
  // Every file attached from the computer goes to the caller's own personal space.
  const { spaceId: personalSpaceId, failed: spacesFailed } = useOwnPersonalSpaceId();
  // A role preview holds no personal space: attaching is unavailable for good, not loading.
  const previewing = useViewAs() !== null;
  const attachTarget = useMemo<AttachTarget>(
    () =>
      personalSpaceId
        ? { spaceId: personalSpaceId }
        : { unavailable: previewing ? "preview" : spacesFailed ? "error" : "loading" },
    [personalSpaceId, previewing, spacesFailed],
  );
  // The configurations say which models a person's own connection may serve; unknown until read.
  const { data: modelConfigs } = useModelConfigs();
  const assistantAccess = useAssistantAccess();
  const assistantModel = useAssistantModel();
  const { mutateAsync: deleteMemory } = useDeleteAssistantMemory();
  // The credentials that name the model picker's groups, as in the dashboard's pickers.
  const { data: credentials } = useModelProviderCredentials();
  const modelCredentials = useMemo(
    () => pickerCredentials(credentials ?? [], userId ?? undefined),
    [credentials, userId],
  );
  // What the thread opens (a file, a call, an agent) shows as its page of the context panel.
  const presentFile = useCallback<OpenFile>(
    (file) =>
      dispatchSidebar({
        type: "show-page",
        page: {
          kind: "file",
          file:
            "local" in file ? { local: file.local, url: URL.createObjectURL(file.local) } : file,
        },
      }),
    [],
  );
  const presentThreadItem = useCallback<OpenThreadItem>(
    (item) => dispatchSidebar({ type: "show-page", page: threadItemPage(item) }),
    [],
  );
  const tracedReply = shownReply(sidebarState);
  const replyTrace = useMemo<ReplyTrace>(
    () => ({
      shown: tracedReply,
      open: (reply) => dispatchSidebar({ type: "open-trace", reply }),
    }),
    [tracedReply],
  );
  // A picked file's object URL lives while the panel holds it. The panel starts empty, so
  // Strict Mode's replay of the first run has nothing to revoke.
  const localUrl = heldLocalUrl(sidebarState);
  useEffect(() => (localUrl ? () => URL.revokeObjectURL(localUrl) : undefined), [localUrl]);

  // Browser back/forward bypasses the chat's selection callback. Clear from the
  // popstate callback (not an effect body) so returning to an old entry never
  // resurrects an artefact the user did not explicitly reopen.
  useEffect(() => {
    const onHistoryNavigation = () => dispatchSidebar({ type: "conversation-change" });
    window.addEventListener("popstate", onHistoryNavigation);
    return () => window.removeEventListener("popstate", onHistoryNavigation);
  }, []);
  // The addresses the chat asks for: a run or a package opens in the space its call named, the
  // organization's pages in this organization. The chat itself names none (`ChatHost`).
  const reachableLink = useReachableSpaceLink();
  const orgHref = useOrgPath();
  const assistantPath = studio("assistant");
  const assistantSettings = useMemo(
    () => (assistantAccess === "granted" ? <Link to={assistantPath} /> : null),
    [assistantAccess, assistantPath],
  );
  const runHref = useCallback(
    (packageId: string, runId: string, spaceId: string | undefined) =>
      reachableLink(studio(runRest(packageId, runId)), spaceId),
    [reachableLink, studio],
  );
  const packageHref = useReachablePackageLink();
  // The very same uploader every SchemaForm file field uses — including its
  // refresh of the org storage gauge — into the space the chat names for each file.
  const uploadFile = useUploadInSpace();
  const queryClient = useQueryClient();
  // The assistant creates and imports packages: the lists show them as the editor's would.
  const onPackagesChanged = useCallback(() => refreshPackageLists(queryClient), [queryClient]);
  if (scopeOutcome === "notFound") return <NotFoundPage />;
  if (scopeOutcome === "pending" && conversationError) {
    return (
      <>
        <ChatTitleCrumb conversationId={conversationId ?? null} transport={transport} />
        <ResourceErrorState error={conversationError} />
      </>
    );
  }
  // Until the conversation is read, its trail and the panel a row opened it with stand.
  const pending = scopeOutcome === "pending";
  // The chat's tools (run agents, inspect runs, search…) are served by the
  // `mcp` module, which is a hard peer requirement of `chat` (enforced at
  // boot) — so tools are always available when the chat is reachable.
  //
  // The shell hands the chat a definite height (its inset never scrolls), so
  // the thread scrolls internally and the composer stays pinned at the bottom.
  // The open conversation's « … » and the context panel's button sit in the shell's header, and the
  // panel beside the page, portaled there for the page's lifetime.
  if (conversation?.object === "agent_conversation") {
    return (
      <ChatTransportProvider value={transport ?? null}>
        <SelectConversationProvider value={onConversationChange}>
          <div className="contents" onClick={followLink}>
            <ChatTitleCrumb
              conversationId={null}
              transport={transport}
              name={
                unstored || conversation.runId === null
                  ? agentName(conversation.agent)
                  : agentConversations.nameOf(conversation)
              }
            />
            <AgentConversation
              key={conversation.id}
              conversation={conversation}
              draft={carried}
              recipient={
                startAgent
                  ? lineFor({
                      packageId: startAgent.packageId,
                      name: agentName(conversation.agent),
                      icon: conversation.agent.icon,
                      color: conversation.agent.color,
                      spaceId: conversation.spaceId,
                    })
                  : undefined
              }
              onStored={
                unstored && startKey ? (run) => onStored(startKey, unstored, run) : undefined
              }
            />
            {recipientStep}
          </div>
        </SelectConversationProvider>
      </ChatTransportProvider>
    );
  }
  const notFound = (words?: { title: string; hint: string }) => (
    <>
      <ChatTitleCrumb conversationId={null} transport={transport} />
      <ConversationNotFound
        t={translate}
        {...words}
        canWrite={can("chat:write")}
        onNew={carried ? () => chooseRecipient(null, carried) : onConversationChange}
      />
    </>
  );
  if (startRun) {
    return (
      <AgentConversationStart
        key={startRun}
        runId={startRun}
        onStart={onStart}
        unknown={notFound()}
      />
    );
  }
  if (startAgent) {
    return (
      <AgentConversationWith
        key={startKey}
        {...startAgent}
        onStart={onStart}
        unavailable={notFound({
          title: translate("agentConversation.unavailable.title"),
          hint: translate("agentConversation.unavailable.hint"),
        })}
      />
    );
  }
  return (
    <ChatTransportProvider value={transport ?? null}>
      <SelectConversationProvider value={onConversationChange}>
        <div className="contents" onClick={followLink}>
          <ChatTitleCrumb conversationId={conversationId ?? null} transport={transport} />
          {!pending && (
            <ShellHeaderActions>
              {withAssistant && (
                <ChatConversationMenu
                  session={withAssistant}
                  t={translate}
                  can={can}
                  renderSpaces={renderSpaces}
                  contextViews={contextViews}
                  agentConversations={agentConversations}
                  RenameModal={RenameModal}
                />
              )}
              <ConversationContextToggle
                open={sidebarState.open}
                activeRuns={activeRuns}
                dispatch={dispatchSidebar}
              />
            </ShellHeaderActions>
          )}
          <ConversationSidebar
            conversationId={conversationId ?? null}
            title={
              withAssistant ? (withAssistant.title ?? translate("threads.new")) : t("products.chat")
            }
            state={sidebarState}
            dispatch={dispatchSidebar}
          />
          {pending ? (
            <ChatConversationSkeleton panelOpen={sidebarState.open} />
          ) : (
            <ChatPage
              transport={transport}
              conversationId={conversationId ?? null}
              newConversationId={assistantId}
              initialDraft={newMessage}
              recipient={lineFor(null)}
              onConversationChange={onConversationChange}
              composerBand={runningAgents}
              onOpenFile={presentFile}
              onOpenThreadItem={presentThreadItem}
              replyTrace={replyTrace}
              useFileImageSrc={useFileImageSrc}
              useConversationFiles={useReplyFiles}
              uploadFile={uploadFile}
              t={translate}
              can={can}
              canIn={canIn}
              actingSpaceIds={actingSpaceIds}
              attachTarget={attachTarget}
              modelConfigs={modelConfigs}
              assistantModel={assistantModel}
              modelCredentials={modelCredentials}
              formatBytes={formatBytes}
              lang={i18n.language}
              modelCompaction={modelCompaction}
              onPackagesChanged={onPackagesChanged}
              deleteMemory={assistantAccess === "granted" ? deleteMemory : null}
              ProposalCard={ProposalCard}
              firstName={firstName || null}
              renderSpaces={renderSpaces}
              runHref={runHref}
              packageHref={packageHref}
              orgHref={orgHref}
              assistantSettings={assistantSettings}
              useSpaceLabelOf={useSpaceLabelOf}
            />
          )}
          {recipientStep}
        </div>
      </SelectConversationProvider>
    </ChatTransportProvider>
  );
}
