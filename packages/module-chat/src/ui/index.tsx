// SPDX-License-Identifier: Apache-2.0

/**
 * Chat module UI — exported from `@appstrate/module-chat/ui`.
 *
 * Architecture (ChatGPT-style):
 *  - The URL is the single source of truth for the active conversation. The host
 *    passes `conversationId` (route param) + `onConversationChange` (navigate).
 *  - One keyed `<Conversation>` per conversation: switching remounts it with a fresh
 *    transcript — no thread-list lifecycle, no local→remote thread races.
 *  - The SERVER is the single writer of the conversation: a send (`POST /chat`) stores the
 *    message and answers `202`; the turn's entries, and the message the model is writing,
 *    arrive on the transcript's stream (`useTranscript`), which resumes after the last entry
 *    held, a reload or a dropped connection alike. The thread is an assistant-ui external store
 *    over that transcript (`chat-thread.ts`).
 */

import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import type { MessageVersions } from "@appstrate/core/chat-contract";
import { useTranscript } from "@appstrate/ui/transcript/use-transcript";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { ConversationSkeleton } from "./conversation-skeleton.tsx";
import { THREAD_SIDE_PADDING_CLASS } from "./phone-text.ts";
import { Thread } from "./thread.tsx";
import {
  ChatTransportProvider,
  ChatHostProvider,
  SelectConversationProvider,
  useChatHost,
} from "./runtime-context.ts";
import type {
  ChatCan,
  ChatHost,
  ChatTranslate,
  ChatTransport,
  OpenFile,
  OpenThreadItem,
  SelectConversation,
  UploadFile,
  UseConversationFiles,
  UseFileImageSrc,
} from "./runtime-context.ts";
export type {
  AttachTarget,
  ChatCan,
  ChatRequest,
  ChatTranslate,
  ChatTransport,
  ConversationContextView,
  ConversationContextViews,
  FollowRuns,
  GetHeaders,
  OpenFile,
  OpenFileTarget,
  OpenThreadItem,
  RenderSpaces,
  RunFollower,
  SelectConversation,
  ThreadItem,
  UseConversationFiles,
} from "./runtime-context.ts";
export { ChatConversationList, ChatConversationMenu } from "./thread-list.tsx";
export { ChatTransportProvider, SelectConversationProvider } from "./runtime-context.ts";
import { ModelPickerProvider, type ModelPickerProps } from "./model-picker.ts";
import { modelSizing } from "./model-fit.ts";
import { fetchModelsEnvelope, selectChatModels, type OrgModelOption } from "./models-data.ts";
import {
  markSessionRead,
  mintSessionId,
  patchSessionsCache,
  sessionQuery,
  sessionQueryKey,
  sessionsQueryKey,
  type SessionHistory,
  type SessionsCache,
} from "./sessions.ts";
import { useActiveSession } from "./use-sessions.ts";
import { conversationTranscriptSource, selectedOriginSpaceId } from "./chat-route.ts";
import { conversationGate } from "./conversation-gate.ts";
import { TurnResendProvider } from "./turn-retry.ts";
import { ConversationPathProvider } from "./conversation-path.ts";
import { ConversationReadBanner } from "./conversation-read-banner.tsx";
import { useConversationLimit } from "./conversation-limit.ts";
import { ConversationScopeProvider, conversationTurnCan } from "./conversation-scope.ts";
import type { ModelChoice } from "./model-choice.ts";
import { useConversationModel } from "./use-conversation-model.ts";
import { ComposerTools } from "./composer-tools.tsx";
import { canPinSkills } from "@appstrate/shared-types/chat/capabilities";
import { hasReply, ReplyFilesProvider } from "./reply-files.ts";
import { ConversationSkillsProvider, useConversationSkills } from "./use-conversation-skills.ts";
import {
  useConversationRuntime,
  type ConversationRuntimeProps,
} from "./use-conversation-runtime.ts";

// Tab visibility as an external store — the mark-read effect must not fire
// while the tab is hidden: SSE-driven invalidations refetch the list even in
// background tabs, and marking a conversation read the user is not looking at
// would silently clear the unread badge on every device.
const subscribeVisibility = (cb: () => void) => {
  document.addEventListener("visibilitychange", cb);
  return () => document.removeEventListener("visibilitychange", cb);
};
const getVisible = () => document.visibilityState === "visible";

/**
 * The chat model catalog under the shell's typed-client key for `GET /api/models`
 * (`[method, path, { params: { header } }]`, org-scoped): one cache entry for both sides, so a
 * catalog change the shell invalidates (model added, credential paired, auto-seed) refetches
 * the chat's too, and neither fetches what the other holds. The entry holds the raw envelope;
 * the chat narrows it with `select`.
 */
function modelsQueryKey(orgId: string | undefined) {
  return ["get", "/api/models", { params: { header: { "X-Org-Id": orgId } } }] as const;
}
/** A catalog change (credential added/revoked) is rare; re-entering the chat page is not. */
const MODELS_STALE_MS = 60_000;
/** Stable empty list so the composer slot memo below does not miss on `undefined`. */
const EMPTY_MODELS: OrgModelOption[] = [];
/** Stable too: the thread's messages read it. */
const NO_VERSIONS: MessageVersions[] = [];

export interface ChatPageProps {
  /**
   * The scoping headers and the request function (see `ChatTransport`). Memoise it: rebuild it
   * only when what it carries changes (the scoping, the list filter).
   */
  transport?: ChatTransport;
  /**
   * Active conversation id (`chs_…`) from the host URL, or `null`/`undefined`
   * for the "new conversation" state. The host wires this to a route param so a
   * refresh restores the same conversation.
   */
  conversationId?: string | null;
  /**
   * Opaque token that changes on every host "new-chat" navigation (e.g. the
   * router's `location.key`). While `conversationId` is null, a fresh
   * conversation id is minted and held stable until this token changes — so the
   * first message won't flip the runtime key (the URL then adopts that id), yet
   * "+"/nav/delete each start a fresh conversation. Router-agnostic: the module
   * never imports a router; the host supplies the signal.
   */
  newChatKey?: string;
  /**
   * Optional text staged in a brand-new conversation's composer. The module
   * never sends it: the reader can edit or discard the handoff before sending.
   */
  initialComposerDraft?: string;
  /**
   * Called when the active conversation changes (selection, new thread, or when
   * a brand-new conversation is created lazily on its first message). The host
   * navigates its URL.
   */
  onConversationChange?: SelectConversation;
  /** What the host stands on the composer (the agents that go). Pass a memoised node. */
  composerBand?: React.ReactNode;
  /**
   * Presents a clicked chat file — or the single file a live run produced —
   * through the host's in-app viewer. Delivered
   * to deep tool UIs via context, not props.
   */
  onOpenFile: OpenFile;
  /** Shows a call or a run in the host's panel (see `OpenThreadItem`). Pass a stable function. */
  onOpenThreadItem: OpenThreadItem;
  /**
   * REQUIRED host services — the chat implements none of them itself (see
   * `runtime-context.ts`): the authenticated image
   * preview hook, the staged uploader, and the translator for user-facing text.
   */
  useFileImageSrc: UseFileImageSrc;
  /** The conversation's files (see `UseConversationFiles`). Pass a stable hook. */
  useConversationFiles: UseConversationFiles;
  uploadFile: UploadFile;
  t: ChatTranslate;
  /** The caller's grants (see `ChatCan`). Pass a stable function. */
  can: ChatCan;
  /** The caller's grants in a named space (see `ChatHost`). Pass a stable function. */
  canIn: ChatHost["canIn"];
  /** The spaces the chat acts in, `null` until known (see `ChatHost`). Pass a stable array. */
  actingSpaceIds: ChatHost["actingSpaceIds"];
  /** Where an attached file goes, or why it cannot (see `ChatHost`). Pass a stable value. */
  attachTarget: ChatHost["attachTarget"];
  /** The organization's model configurations, `undefined` until known (see `ChatHost`). Pass a stable array. */
  modelConfigs: ChatHost["modelConfigs"];
  /**
   * The assistant's own model, which a conversation that chose none is on: `undefined` while it is
   * read, `null` when it is not known. Pass a stable value.
   */
  assistantModel: ModelChoice | null | undefined;
  /** The credentials naming the model picker's groups (see `ChatHost`). Pass a stable array. */
  modelCredentials: ChatHost["modelCredentials"];
  /** Renders a byte count in the host's language. Pass a stable function. */
  formatBytes: ChatHost["formatBytes"];
  /** The host's UI language (see `ChatHost`). */
  lang: ChatHost["lang"];
  /** Refreshes the host's package lists (see `ChatHost`). Pass a stable function. */
  onPackagesChanged: ChatHost["onPackagesChanged"];
  /** Erases a memory of the assistant (see `ChatHost`). Pass a stable function. */
  deleteMemory: ChatHost["deleteMemory"];
  /** Draws a change the assistant proposed (see `ChatHost`). Pass a stable component. */
  ProposalCard: ChatHost["ProposalCard"];
  /** The user's first name, greeted on a new conversation (see `ChatHost`). */
  firstName?: ChatHost["firstName"];
  /** Names spaces (see `ChatHost`). Pass a stable function. */
  renderSpaces: ChatHost["renderSpaces"];
  /** Addresses (see `ChatHost`). Pass stable functions. */
  runHref: ChatHost["runHref"];
  packageHref: ChatHost["packageHref"];
  orgHref: ChatHost["orgHref"];
  /** The link to the assistant's settings (see `ChatHost`). Pass a stable element. */
  assistantSettings: ChatHost["assistantSettings"];
  /** Names a space in plain text (see `ChatHost`). Pass a stable hook. */
  useSpaceLabelOf: ChatHost["useSpaceLabelOf"];
}

export function ChatPage({
  transport,
  conversationId,
  newChatKey,
  initialComposerDraft,
  onConversationChange,
  composerBand,
  onOpenFile,
  onOpenThreadItem,
  useFileImageSrc,
  useConversationFiles,
  uploadFile,
  t,
  can,
  canIn,
  actingSpaceIds,
  attachTarget,
  modelConfigs,
  assistantModel,
  modelCredentials,
  formatBytes,
  lang,
  onPackagesChanged,
  deleteMemory,
  ProposalCard,
  firstName,
  renderSpaces,
  runHref,
  packageHref,
  orgHref,
  assistantSettings,
  useSpaceLabelOf,
}: ChatPageProps) {
  // The conversation the runtime is bound to. A persisted conversation's id
  // comes from the URL and wins; for a brand-new one we mint an
  // id and keep it stable until the host signals a new-chat navigation
  // (`newChatKey` changes). The conversation is created lazily, server-side, on
  // its first message (ChatGPT-style) — at which point the URL adopts THIS id,
  // so the `??` short-circuits and the runtime key never flips under the send.
  // `newChatKey` is intentionally a dependency though the body never reads it:
  // its change is the signal to re-mint a fresh conversation id on a new-chat
  // navigation. (Statically "unnecessary", semantically required.)
  // oxlint-disable-next-line react/exhaustive-deps
  const activeId = useMemo(() => conversationId ?? mintSessionId(), [conversationId, newChatKey]);
  // Whether the active conversation already exists server-side (its id is in the
  // URL). A not-yet-persisted conversation is known-empty → skip its history GET.
  const isPersisted = conversationId != null;

  // The model catalog is a React Query, not a per-mount fetch: re-entering the chat page within
  // `staleTime` reuses the cached list instead of re-hitting `/api/models` just as the composer
  // becomes usable. The key is the shell's own, per organization. A failed GET rejects (see
  // `fetchModelsEnvelope`): an outage is an error React Query retries, never an empty catalog.
  const modelsQuery = useQuery({
    queryKey: modelsQueryKey(transport?.orgId),
    queryFn: () => fetchModelsEnvelope(transport!.request),
    select: selectChatModels,
    enabled: !!transport,
    staleTime: MODELS_STALE_MS,
  });
  const models = modelsQuery.data ?? EMPTY_MODELS;
  const modelsPending = modelsQuery.isPending || assistantModel === undefined;
  const modelsFailed = modelsQuery.isError;

  // Unread replies for conversations the user left mid-generation. `unread` is
  // server-computed (read-state lives in `chat_sessions`, shared across
  // devices); the list stays fresh via the `chat_session_update` SSE signal.
  // There is no toast — the pill is the only notification.
  const activeRow = useActiveSession(transport, activeId, isPersisted);
  const {
    selected: selectedModel,
    pick,
    setGeneration,
    choiceForTurn,
  } = useConversationModel({
    transport,
    id: activeId,
    stored: activeRow,
    assistant: assistantModel ?? null,
    models: modelsQuery.data,
  });
  // The list is read under the host's space filter, and so is its cache key (see `sessions.ts`).
  const filterSpaceId = transport?.spaceId ?? null;
  const queryClient = useQueryClient();
  const visible = useSyncExternalStore(subscribeVisibility, getVisible, getVisible);

  // Self-healing mark-read: whenever the server reports the OPEN conversation
  // unread (on open, or when a reply finalizes while the user is watching),
  // patch the cache read immediately (clears badge + dots, and guards against
  // re-firing) then persist via PUT. Gated on tab visibility — a background
  // tab receives SSE-driven refetches too, and must not mark read what the
  // user is not looking at; `visible` flipping true re-runs the effect. A
  // failed PUT self-heals on the next signal/refetch; a duplicate PUT from a
  // refetch landing mid-flight is idempotent (monotonic marker) server-side.
  // External-system sync in an effect (no setState) — React Compiler-safe.
  const canWrite = can("chat:write");
  useEffect(() => {
    // Marking read is a write (`chat:write`); a read-only caller keeps the dot.
    if (!visible || !canWrite || !transport || !activeRow?.unread) return;
    queryClient.setQueryData<SessionsCache>(
      sessionsQueryKey(transport.orgId, filterSpaceId),
      (prev) =>
        patchSessionsCache(prev, (rows) =>
          rows.map((s) => (s.id === activeId ? { ...s, unread: false } : s)),
        ),
    );
    queryClient.setQueryData<SessionHistory | null>(
      sessionQueryKey(transport.orgId, activeId),
      (prev) => prev && { ...prev, unread: false },
    );
    void markSessionRead(transport, activeId).catch(() => {});
  }, [activeRow?.unread, activeId, transport, filterSpaceId, queryClient, visible, canWrite]);

  // The host services, published as ONE value (see `runtime-context.ts`). Every
  // member is a stable host function, so this object is referentially stable
  // between renders and consumers re-render no more than with a context each.
  const selectedPreset = models.find((model) => model.id === selectedModel.id);
  const modelLabel = selectedPreset?.label ?? selectedPreset?.modelId ?? null;
  const selectedSizing = useMemo(
    () => (selectedPreset ? modelSizing(selectedPreset) : null),
    [selectedPreset],
  );
  const host = useMemo<ChatHost>(
    () => ({
      openFile: onOpenFile,
      openThreadItem: onOpenThreadItem,
      useFileImageSrc,
      useConversationFiles,
      t,
      can,
      canIn,
      actingSpaceIds,
      attachTarget,
      modelConfigs,
      modelCredentials,
      formatBytes,
      lang,
      onPackagesChanged,
      deleteMemory,
      ProposalCard,
      firstName,
      modelId: selectedModel.id,
      modelSends: selectedModel.sends,
      modelLabel,
      modelSizing: selectedSizing,
      renderSpaces,
      runHref,
      packageHref,
      orgHref,
      assistantSettings,
      useSpaceLabelOf,
    }),
    [
      onOpenFile,
      onOpenThreadItem,
      useFileImageSrc,
      useConversationFiles,
      t,
      can,
      canIn,
      actingSpaceIds,
      attachTarget,
      modelConfigs,
      modelCredentials,
      formatBytes,
      lang,
      onPackagesChanged,
      deleteMemory,
      ProposalCard,
      firstName,
      selectedModel,
      modelLabel,
      selectedSizing,
      renderSpaces,
      runHref,
      packageHref,
      orgHref,
      assistantSettings,
      useSpaceLabelOf,
    ],
  );

  // Built once per catalog/selection change, NOT per `ChatPage` render: this
  // page re-renders on every session-list refetch (SSE frame, safety-net poll,
  // the local-first row patch on send), and an inline object here would hand
  // `ModelPickerProvider` a new value each time and re-render every reader.
  const modelPicker = useMemo<ModelPickerProps>(
    () => ({
      models,
      selectedId: selectedModel.id,
      onSelect: pick,
      generation: selectedModel.generation,
      onGenerationChange: setGeneration,
      pending: modelsPending,
      failed: modelsFailed,
    }),
    [models, selectedModel, pick, setGeneration, modelsPending, modelsFailed],
  );

  // The active row reduced to primitives so the memoised `Conversation` re-renders only when
  // they change (a few times per turn), not on every list refetch. `generating` says a turn this
  // page did not send is running; the origin and the limit are the stored ones
  // `useConversationLimit` reads.
  const serverGenerating = activeRow?.generating;
  const storedSpaceId = activeRow?.spaceId;
  const storedRestricted = activeRow?.restricted;

  return (
    <ChatTransportProvider value={transport ?? null}>
      <SelectConversationProvider value={onConversationChange ?? null}>
        <ChatHostProvider value={host}>
          <ModelPickerProvider value={modelPicker}>
            {/* The conversation list and the conversation's « … » are NOT here:
              they are the shell's navigation and header actions, mounted by
              the host from `ChatConversationList` / `ChatConversationMenu`.
              What is left is the thread itself. */}
            {/* A plain div, not a `main`: the host shell's inset already IS the
              page's `main` landmark, and two nested ones name two pages. */}
            <div className="bg-canvas flex size-full min-h-0 min-w-0 flex-col overflow-hidden">
              <Conversation
                key={activeId}
                id={activeId}
                transport={transport}
                isPersisted={isPersisted}
                initialComposerDraft={isPersisted ? undefined : initialComposerDraft}
                onConversationChange={onConversationChange}
                uploadFile={uploadFile}
                canWrite={canWrite}
                serverGenerating={serverGenerating}
                storedSpaceId={storedSpaceId}
                storedRestricted={storedRestricted}
                activeRuns={activeRow?.active_runs}
                choiceForTurn={choiceForTurn}
                composerBand={composerBand}
              />
            </div>
          </ModelPickerProvider>
        </ChatHostProvider>
      </SelectConversationProvider>
    </ChatTransportProvider>
  );
}

interface ConversationProps extends Pick<
  ConversationRuntimeProps,
  | "id"
  | "transport"
  | "isPersisted"
  | "onConversationChange"
  | "uploadFile"
  | "serverGenerating"
  | "choiceForTurn"
> {
  initialComposerDraft?: string;
  /** `chat:write`: the composer placeholder and the not-found screen's new-conversation action. */
  canWrite: boolean;
  /** Server session row origin space; `undefined` = no row. */
  storedSpaceId: string | null | undefined;
  /** Server session row limit; `undefined` = no row. */
  storedRestricted: boolean | undefined;
  /** Server session row count of the runs it launched that go; `undefined` = no row. */
  activeRuns: number | undefined;
  /** See `ChatPageProps`. */
  composerBand: React.ReactNode;
}

/**
 * Loads a conversation and its transcript, then mounts the thread. A not-yet-persisted
 * conversation is known-empty: nothing is read until its first send is accepted, and then the
 * transcript is followed from its first entry without unmounting the thread.
 *
 * `memo`: `ChatPage` re-renders on every session-list refetch, and this subtree hosts the
 * thread. Every prop is either a primitive (`id`, `isPersisted`, the `server*` / `stored*`
 * fields of the active row, `activeRuns`) or a host value the host memoises (`onConversationChange`,
 * `uploadFile`, `composerBand`, and `transport`, rebuilt when the list filter changes), so a list refetch that
 * leaves the active row untouched is a no-op here.
 */
const Conversation = memo(function Conversation({
  id,
  transport,
  isPersisted,
  canWrite,
  storedSpaceId,
  storedRestricted,
  ...rest
}: ConversationProps) {
  // Frozen at mount: the URL adopts a new conversation's id on its first send without
  // remounting, and the loading gate below must not unmount the thread then.
  const [persistedAtMount] = useState(isPersisted);
  const host = useChatHost();
  const { t, actingSpaceIds } = host;
  // A new conversation exists once its first send is accepted: it is read, and its transcript followed, then.
  const [created, setCreated] = useState(false);
  const followed = persistedAtMount || created;
  const history = useQuery({ ...sessionQuery(transport, id), enabled: followed });
  const source = useMemo(
    () => (transport && followed ? conversationTranscriptSource(transport, id) : null),
    [transport, id, followed],
  );
  const transcript = useTranscript(source);
  const onCreated = useCallback(() => setCreated(true), []);

  // The conversation's origin space and limit: the session row's once it exists, the selected
  // space and a local choice before its first message (see `conversation-limit.ts`).
  const { scope, getCreation } = useConversationLimit({
    id,
    transport,
    persistedAtMount,
    stored:
      storedRestricted === undefined
        ? undefined
        : { spaceId: storedSpaceId ?? null, restricted: storedRestricted },
    selectedSpaceId: selectedOriginSpaceId(transport, actingSpaceIds),
    generating: rest.serverGenerating === true,
  });

  // No picker on a failed read: it would show the defaults, and a change would
  // send them over the stored choice.
  const turnCan = conversationTurnCan(scope, host);
  const showPicker = canPinSkills(turnCan) && !(persistedAtMount && history.isError);
  // The session detail's skills once the server holds the row, a local selection before. Gated
  // here for the turn (`turnSkills` bypasses the provider) and below for what the thread shows.
  const conversationSkills = useConversationSkills({
    transport,
    id,
    persisted: persistedAtMount,
    enabled: showPicker,
  });
  const tools = <ComposerTools />;

  const gate = conversationGate({
    persisted: persistedAtMount,
    created,
    row: history.isPending ? "pending" : history.data === null ? "missing" : "read",
    transcript: transcript.status,
    entries: transcript.entries.length,
  });
  // No composer on a 404: the server would create a session under that id.
  if (gate === "missing") {
    return <ConversationNotFound canWrite={canWrite} onNew={rest.onConversationChange} />;
  }
  if (gate === "error") {
    return <ConversationLoadFailed onRetry={transcript.retry} retrying={transcript.retrying} />;
  }
  if (gate === "loading") {
    return (
      <ConversationSkeleton
        label={t("conversation.loading")}
        placeholder={turnCan("chat:write") ? t("composer.placeholder") : null}
        disclaimer={t("thread.disclaimer")}
      />
    );
  }

  return (
    <ConversationScopeProvider value={scope}>
      {/* The panel, the `/` menu's skills and the thread's pin action, where the selection can change. */}
      <ConversationSkillsProvider value={showPicker ? conversationSkills : null}>
        <ConversationInner
          id={id}
          transport={transport}
          isPersisted={persistedAtMount}
          transcript={transcript}
          versions={history.data?.versions ?? NO_VERSIONS}
          onCreated={onCreated}
          composerTools={tools}
          turnSkills={conversationSkills}
          getCreation={getCreation}
          {...rest}
        />
      </ConversationSkillsProvider>
    </ConversationScopeProvider>
  );
});

function ConversationLoadFailed({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
  const { t } = useChatHost();
  return (
    <div
      role="alert"
      data-testid="chat-conversation-load-failed"
      className={cn(
        "flex h-full flex-col items-center justify-center gap-3 text-center",
        THREAD_SIDE_PADDING_CLASS,
      )}
    >
      <p className="text-sm font-medium">{t("conversation.loadFailed.title")}</p>
      <p className="text-muted-foreground max-w-sm text-sm">{t("conversation.loadFailed.hint")}</p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onRetry}
        disabled={retrying}
        aria-busy={retrying}
      >
        {t("conversation.loadFailed.retry")}
      </Button>
    </div>
  );
}

function ConversationNotFound({
  canWrite,
  onNew,
}: {
  canWrite: boolean;
  onNew: SelectConversation | undefined;
}) {
  const { t } = useChatHost();
  return (
    <div
      role="status"
      data-testid="chat-conversation-not-found"
      className={cn(
        "flex h-full flex-col items-center justify-center gap-3 text-center",
        THREAD_SIDE_PADDING_CLASS,
      )}
    >
      <p className="text-sm font-medium">{t("conversation.notFound.title")}</p>
      <p className="text-muted-foreground max-w-sm text-sm">{t("conversation.notFound.hint")}</p>
      {canWrite && onNew ? (
        <Button type="button" variant="outline" size="sm" onClick={() => onNew(null)}>
          {t("threads.new")}
        </Button>
      ) : null}
    </div>
  );
}

function ConversationInner({
  composerTools,
  composerBand,
  activeRuns,
  initialComposerDraft,
  ...props
}: ConversationRuntimeProps &
  Pick<ConversationProps, "initialComposerDraft" | "composerBand" | "activeRuns"> & {
    composerTools: React.ReactNode;
  }) {
  const { transcript } = props;
  const { runtime, messageQueue, resend, path } = useConversationRuntime(props);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ConversationPathProvider value={path}>
        <TurnResendProvider value={resend}>
          {/* The same tree with or without the banner: its slot is kept, so the thread never remounts. */}
          <div className="flex min-h-0 flex-1 flex-col">
            {transcript.status === "error" ? (
              <ConversationReadBanner onRetry={transcript.retry} retrying={transcript.retrying} />
            ) : null}
            <div className="min-h-0 flex-1">
              <ReplyFilesProvider conversationId={props.id} active={hasReply(transcript)}>
                <Thread
                  composerTools={composerTools}
                  composerBand={composerBand}
                  activeRuns={activeRuns}
                  initialComposerDraft={initialComposerDraft}
                  messageQueue={messageQueue}
                />
              </ReplyFilesProvider>
            </div>
          </div>
        </TurnResendProvider>
      </ConversationPathProvider>
    </AssistantRuntimeProvider>
  );
}
