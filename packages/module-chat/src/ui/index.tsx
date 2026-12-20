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

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
} from "@assistant-ui/react";
import { useTranscript, type TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { ConversationSkeleton } from "./conversation-skeleton.tsx";
import { THREAD_SIDE_PADDING_CLASS } from "./phone-text.ts";
import { useLatest } from "./use-latest.ts";
import { recordUploadResolutions } from "./upload.ts";
import { Thread } from "./thread.tsx";
import { createMessageQueue } from "./message-queue.ts";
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
  GetHeaders,
  OpenFile,
  OpenFileTarget,
  OpenThreadItem,
  RenderSpaces,
  SelectConversation,
  ThreadItem,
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
  orgSessionsQueryKey,
  sessionsQueryKey,
  startTurnRow,
  stopSession,
  type SessionHistory,
  type SessionsCache,
} from "./sessions.ts";
import { useActiveSession } from "./use-sessions.ts";
import { setSessionAwaitingCreation } from "./session-creation.ts";
import { storedTranscriptQueryKey } from "./stored-conversation.ts";
import {
  conversationTranscriptSource,
  readEntriesAfter,
  selectedOriginSpaceId,
  sendTurn,
  submittedTurnOf,
  turnBody,
  type ConversationCreation,
  type SubmittedTurn,
} from "./chat-route.ts";
import { convertChatMessage, createChatThread, type PendingTurn } from "./chat-thread.ts";
import { conversationGate } from "./conversation-gate.ts";
import { LOST_ANSWER, TurnResendProvider, answerWasLost, storedEntryOfTurn } from "./turn-retry.ts";
import { ConversationReadBanner } from "./conversation-read-banner.tsx";
import { conversationRunning, useServerSaysIdle } from "./conversation-running.ts";
import { turnRefusalOf } from "../turn-error.ts";
import { useConversationLimit } from "./conversation-limit.ts";
import {
  ConversationScopeProvider,
  useConversationScope,
  conversationTurnCan,
} from "./conversation-scope.ts";
import {
  subscribeGeneration,
  subscribeModel,
  attachConversation,
  getCompatibleGenerationSettings,
  getSelectedModel,
  editGenerationSettings,
  setModelCatalog,
  setSelectedModel,
} from "./model-store.ts";
import { getContextAllSpacesEnabled } from "./context-all-spaces-store.ts";
import { useOffersContextAllSpaces } from "./composer-panel.ts";
import { getInlineRunModelEnabled } from "./inline-run-model-store.ts";
import { latestTurnModelId } from "./turn-model.ts";
import { ComposerTools } from "./composer-tools.tsx";
import { canPinSkills } from "../capabilities.ts";
import { createChatAttachmentAdapter } from "./attachment-adapter.ts";
import { publishLiveConversation, withdrawLiveConversation } from "./live-conversation.ts";
import {
  ConversationSkillsProvider,
  useConversationSkills,
  type ConversationSkillsState,
} from "./use-conversation-skills.ts";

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
  /** The credentials naming the model picker's groups (see `ChatHost`). Pass a stable array. */
  modelCredentials: ChatHost["modelCredentials"];
  /** Renders a byte count in the host's language. Pass a stable function. */
  formatBytes: ChatHost["formatBytes"];
  /** The host's UI language (see `ChatHost`). */
  lang: ChatHost["lang"];
  /** Refreshes the host's package lists (see `ChatHost`). Pass a stable function. */
  onPackagesChanged: ChatHost["onPackagesChanged"];
  /** The user's first name, greeted on a new conversation (see `ChatHost`). */
  firstName?: ChatHost["firstName"];
  /** Names spaces (see `ChatHost`). Pass a stable function. */
  renderSpaces: ChatHost["renderSpaces"];
  /** Addresses (see `ChatHost`). Pass stable functions. */
  runHref: ChatHost["runHref"];
  packageHref: ChatHost["packageHref"];
  orgHref: ChatHost["orgHref"];
  /** Names a space in plain text (see `ChatHost`). Pass a stable hook. */
  useSpaceLabelOf: ChatHost["useSpaceLabelOf"];
}

export function ChatPage({
  transport,
  conversationId,
  newChatKey,
  initialComposerDraft,
  onConversationChange,
  onOpenFile,
  onOpenThreadItem,
  useFileImageSrc,
  uploadFile,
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
  firstName,
  renderSpaces,
  runHref,
  packageHref,
  orgHref,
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
  // eslint-disable-next-line react-hooks/exhaustive-deps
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
  const modelsPending = modelsQuery.isPending;
  const modelsFailed = modelsQuery.isError;
  // Model selection lives in an external store (localStorage-backed), not React
  // state: the transport's header builder reads it per request through a stable
  // function (see ConversationInner), so a switch applies to the very next send
  // without remounting the conversation. This hook only mirrors it for the picker.
  const selectedModel = useSyncExternalStore(subscribeModel, getSelectedModel, getSelectedModel);
  const generation = useSyncExternalStore(
    subscribeGeneration,
    getCompatibleGenerationSettings,
    getCompatibleGenerationSettings,
  );

  // Runs on every catalog change (first load, refetch after `staleTime`), not
  // just on mount — a cached list served on re-entry still has to reconcile
  // the selection. External-store sync in an effect (no setState).
  useEffect(() => {
    if (modelsQuery.data) setModelCatalog(modelsQuery.data);
  }, [modelsQuery.data]);

  // Unread replies for conversations the user left mid-generation. `unread` is
  // server-computed (read-state lives in `chat_sessions`, shared across
  // devices); the list stays fresh via the `chat_session_update` SSE signal.
  // There is no toast — the pill is the only notification.
  const activeRow = useActiveSession(transport, activeId, isPersisted);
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
  const selectedPreset = models.find((model) => model.id === selectedModel);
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
      firstName,
      modelId: selectedModel,
      modelLabel,
      modelSizing: selectedSizing,
      renderSpaces,
      runHref,
      packageHref,
      orgHref,
      useSpaceLabelOf,
    }),
    [
      onOpenFile,
      onOpenThreadItem,
      useFileImageSrc,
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
      firstName,
      selectedModel,
      modelLabel,
      selectedSizing,
      renderSpaces,
      runHref,
      packageHref,
      orgHref,
      useSpaceLabelOf,
    ],
  );

  // Built once per catalog/selection change, NOT per `ChatPage` render: this
  // page re-renders on every session-list refetch (SSE frame, safety-net poll,
  // the local-first row patch on send), and an inline object here would hand
  // `ModelPickerProvider` a new value each time and re-render every reader. The
  // setters are stable module functions, so the deps are exactly the values
  // the picker displays.
  const modelPicker = useMemo<ModelPickerProps>(
    () => ({
      models,
      selectedId: selectedModel,
      onSelect: setSelectedModel,
      generation,
      onGenerationChange: editGenerationSettings,
      pending: modelsPending,
      failed: modelsFailed,
    }),
    [models, selectedModel, generation, modelsPending, modelsFailed],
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
              />
            </div>
          </ModelPickerProvider>
        </ChatHostProvider>
      </SelectConversationProvider>
    </ChatTransportProvider>
  );
}

interface ConversationProps {
  id: string;
  transport?: ChatTransport;
  isPersisted: boolean;
  initialComposerDraft?: string;
  onConversationChange?: SelectConversation;
  /** The host's uploader, which the conversation's attachment adapter stages files through. */
  uploadFile: UploadFile;
  /** `chat:write`: the composer placeholder and the not-found screen's new-conversation action. */
  canWrite: boolean;
  /** Server session row `generating`, from the list or the conversation; `undefined` = no row. */
  serverGenerating: boolean | undefined;
  /** Server session row origin space; `undefined` = no row. */
  storedSpaceId: string | null | undefined;
  /** Server session row limit; `undefined` = no row. */
  storedRestricted: boolean | undefined;
}

/**
 * Loads a conversation and its transcript, then mounts the thread. A not-yet-persisted
 * conversation is known-empty: nothing is read until its first send is accepted, and then the
 * transcript is followed from its first entry without unmounting the thread.
 *
 * `memo`: `ChatPage` re-renders on every session-list refetch, and this subtree hosts the
 * thread. Every prop is either a primitive (`id`, `isPersisted`, the `server*` / `stored*`
 * fields of the active row) or a host value the host memoises (`onConversationChange`,
 * `uploadFile`, and `transport`, rebuilt when the list filter changes), so a list refetch that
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
  const history = useQuery({ ...sessionQuery(transport, id), enabled: persistedAtMount });
  // A new conversation exists once its first send is accepted: its transcript is followed then.
  const [created, setCreated] = useState(false);
  const followed = persistedAtMount || created;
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
  const showPicker = canPinSkills(turnCan) && !history.isError;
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

/** The reply to the send accepted as `userEntryId` has not ended yet. */
function awaitsReply(
  entries: TranscriptReading["entries"],
  userEntryId: string | null,
): userEntryId is string {
  if (userEntryId === null) return false;
  const after = Number(userEntryId);
  return !entries.some(
    (entry) => entry.kind === "step" && entry.type === "turn_end" && Number(entry.id) > after,
  );
}

/** The transcript ends on a turn no `turn_end` closed. */
function endsOpen(entries: TranscriptReading["entries"]): boolean {
  const last = entries[entries.length - 1];
  return last !== undefined && !(last.kind === "step" && last.type === "turn_end");
}

function ConversationInner({
  id,
  transport,
  transcript,
  onCreated,
  isPersisted,
  initialComposerDraft,
  onConversationChange,
  uploadFile,
  composerTools,
  serverGenerating,
  turnSkills,
  getCreation,
}: Omit<ConversationProps, "canWrite" | "storedSpaceId" | "storedRestricted"> & {
  composerTools: React.ReactNode;
  transcript: TranscriptReading;
  /** The first send of a new conversation was accepted: the server holds it now. */
  onCreated: () => void;
  /** The skills a first turn creates the conversation with. */
  turnSkills: Pick<ConversationSkillsState, "takeForTurn">;
  /** The origin space and limit the turn being sent creates the conversation with. */
  getCreation: () => ConversationCreation | undefined;
}) {
  const queryClient = useQueryClient();
  const { t, attachTarget } = useChatHost();
  const scope = useConversationScope();
  const { takeForTurn } = turnSkills;
  // File attachments: the composer stages picked files through the HOST uploader, into the
  // caller's personal space, as `upload://` file parts the server materializes into durable
  // files of the conversation.
  const getAttachTarget = useLatest(attachTarget);
  const attachments = useMemo(
    () =>
      createChatAttachmentAdapter({
        upload: uploadFile,
        t,
        attachTarget: getAttachTarget,
      }),
    [uploadFile, t, getAttachTarget],
  );
  const listOrgId = transport?.orgId;
  const filterSpaceId = transport?.spaceId ?? null;
  // Read when the turn starts (the row it creates), not a reason to re-run the effect below.
  const getScope = useLatest(scope);
  // Sent only while the switch is offered: a hidden switch left on must not widen the turn.
  const getOffersContextAllSpaces = useLatest(useOffersContextAllSpaces());
  const getTransport = useLatest(transport);
  const { entries, live } = transcript;
  const getEntries = useLatest(entries);

  // The messages sent from this page, shown until their stored entries arrive.
  const [pending, setPending] = useState<readonly PendingTurn[]>([]);
  // A send is on its way to the server.
  const [sending, setSending] = useState(false);
  // The last send the server accepted: its turn runs until a `turn_end` follows its message.
  const [acceptedEntryId, setAcceptedEntryId] = useState<string | null>(null);
  // Running while a send is out, while the reply to an accepted one has not ended, while the
  // model writes, and while the server says a turn it did not get from this page runs.
  const serverSaysIdle = useServerSaysIdle(serverGenerating, sending, transcript);
  const running = conversationRunning({
    sending,
    awaitingReply: awaitsReply(entries, acceptedEntryId),
    writing: live.length > 0,
    serverGenerating,
    endsOpen: endsOpen(entries),
    serverSaysIdle,
  });

  const [buildThread] = useState(createChatThread);
  const messages = useMemo(
    () => buildThread({ entries, live, pending, running }),
    [buildThread, entries, live, pending, running],
  );

  // Pre-select the model of this conversation's newest turn. A layout effect,
  // so the composer never paints one frame of the stored default first.
  const [seedModelId] = useState(() => latestTurnModelId(messages));
  useLayoutEffect(() => {
    attachConversation(id, seedModelId);
  }, [id, seedModelId]);

  // Detach on unmount, in its own effect so a re-run above never drops a pick.
  useLayoutEffect(() => () => attachConversation(null, null), []);

  // On the first message of a brand-new conversation, adopt its id into the URL (the server
  // creates the session on that same POST). `id` is stable across this navigation (ChatPage's
  // `??` keeps it once the URL holds it), so the thread never remounts under the send.
  const announced = useRef(isPersisted);
  // The server accepted a turn of this conversation: it exists, and its readers may read it.
  const confirmed = useRef(isPersisted);
  useEffect(() => () => setSessionAwaitingCreation(id, false), [id]);

  // The turns not accepted yet, by `localId`: what a refused one is sent again with, and the last
  // entry held when it first went out (a stored copy of it comes after).
  const sentTurns = useRef(new Map<string, { turn: SubmittedTurn; after: string | null }>());
  // The turns on their way to the server: one send each at a time.
  const delivering = useRef(new Set<string>());
  const getPending = useLatest(pending);

  // The server accepted the turn `localId` as the stored entry `userEntryId`.
  const accept = useCallback(
    (localId: string, userEntryId: string, creating: boolean) => {
      const current = getTransport();
      sentTurns.current.delete(localId);
      setPending((previous) =>
        previous.map((held) =>
          held.localId === localId ? { ...held, userEntryId, refusal: undefined } : held,
        ),
      );
      setAcceptedEntryId(userEntryId);
      if (creating && current) {
        confirmed.current = true;
        // A reader enabled after an earlier refusal cached "no such conversation".
        void queryClient.invalidateQueries({ queryKey: sessionQueryKey(current.orgId, id) });
        void queryClient.invalidateQueries({
          queryKey: storedTranscriptQueryKey(current.orgId, id),
        });
        onCreated();
      }
    },
    [getTransport, queryClient, id, onCreated],
  );

  // Sends the turn `localId` (already pending), as a fresh send would be computed now. With
  // `reconcile`, the stored transcript is read first: a send whose answer was lost may be stored.
  const deliver = useCallback(
    async (localId: string, turn: SubmittedTurn, reconcile: boolean) => {
      const current = getTransport();
      // A turn needs the organization's route: without the host's transport there is nowhere to send it.
      if (!current) throw new Error("module-chat: a turn was sent before the host's transport");
      if (delivering.current.has(localId)) return;
      delivering.current.add(localId);
      // Every send until one is accepted may be the one that creates the conversation, so the
      // readers wait for its answer each time; the URL adopts the id once.
      const creating = !confirmed.current;
      if (creating) setSessionAwaitingCreation(id, true);
      if (!announced.current) {
        announced.current = true;
        onConversationChange?.(id);
      }
      setSending(true);
      try {
        if (reconcile) {
          const sentAfter = Number(sentTurns.current.get(localId)?.after ?? 0);
          const known = getEntries();
          // Neither an entry held before the send, nor one another send was accepted as.
          const excluded = new Set([
            ...known.filter((entry) => Number(entry.id) <= sentAfter).map((entry) => entry.id),
            ...getPending().flatMap((other) => other.userEntryId ?? []),
          ]);
          const unseen = await readEntriesAfter(
            current,
            id,
            known.length > 0 ? known[known.length - 1]!.id : null,
          ).catch(() => []);
          const storedId = storedEntryOfTurn([...known, ...unseen], turn.parts, excluded);
          if (storedId !== null) {
            accept(localId, storedId, creating);
            return;
          }
        }
        const accepted = await sendTurn(
          current,
          turnBody({
            id,
            message: turn.message,
            modelId: getSelectedModel(),
            generation: getCompatibleGenerationSettings(),
            inlineRunsUseChatModel: getInlineRunModelEnabled(),
            contextAllSpaces: getOffersContextAllSpaces() && getContextAllSpacesEnabled(),
            skills: takeForTurn(),
            creation: getCreation(),
          }),
        );
        // The stored file each attachment became, so its chip opens before its entry arrives.
        recordUploadResolutions(accepted.uploads);
        accept(localId, accepted.user_entry_id, creating);
      } catch (error) {
        const refusal = turnRefusalOf(error) ?? LOST_ANSWER;
        setPending((previous) =>
          previous.map((held) => (held.localId === localId ? { ...held, refusal } : held)),
        );
      } finally {
        delivering.current.delete(localId);
        setSending(false);
        if (creating) setSessionAwaitingCreation(id, false);
      }
    },
    [
      id,
      getTransport,
      getEntries,
      getPending,
      accept,
      onConversationChange,
      getOffersContextAllSpaces,
      takeForTurn,
      getCreation,
    ],
  );

  const onNew = useCallback(
    async (append: AppendMessage) => {
      const localId = crypto.randomUUID();
      const turn = submittedTurnOf(append, localId);
      const held = getEntries();
      const stored = new Set(held.map((entry) => entry.id));
      // A refused send is replaced by the next one the composer sends.
      for (const refused of getPending()) {
        if (refused.refusal !== undefined) sentTurns.current.delete(refused.localId);
      }
      sentTurns.current.set(localId, { turn, after: held[held.length - 1]?.id ?? null });
      setPending((previous) => [
        ...previous.filter(
          (held) =>
            held.refusal === undefined &&
            (held.userEntryId === null || !stored.has(held.userEntryId)),
        ),
        { localId, parts: turn.parts, userEntryId: null },
      ]);
      await deliver(localId, turn, false);
    },
    [getEntries, getPending, deliver],
  );

  // « Réessayer » on a refused send: the same turn again, under the same message. A send whose
  // answer was lost is first looked up in the stored transcript.
  const resend = useCallback(
    (localId: string) => {
      const held = sentTurns.current.get(localId);
      const refused = getPending().find((turn) => turn.localId === localId);
      if (!held || refused?.refusal === undefined) return;
      const lost = answerWasLost(refused.refusal);
      setPending((previous) =>
        previous.map((turn) => (turn.localId === localId ? { ...turn, refusal: undefined } : turn)),
      );
      void deliver(localId, held.turn, lost);
    },
    [getPending, deliver],
  );

  useEffect(() => {
    publishLiveConversation(id, { messages, running });
  }, [id, messages, running]);
  useEffect(() => () => withdrawLiveConversation(id), [id]);
  // LOCAL-FIRST sidebar state for this conversation. The turn's lifecycle is known right here
  // (`running`) — waiting for the server round-trip (NOTIFY → SSE → refetch) leaves the spinner
  // blind for seconds. So on every send we patch our own row into the cache (spinner on, fresh
  // timestamp, moved to the top — the list is updatedAt-desc, so this mirrors the server ordering
  // and also creates the row for a brand-new conversation the server hasn't persisted yet). When
  // the turn settles we flip the spinner off and invalidate once to reconcile the server-derived
  // fields (title, unread, authoritative updatedAt).
  const wasRunning = useRef(false);
  useEffect(() => {
    const listKey = sessionsQueryKey(listOrgId, filterSpaceId);
    if (running) {
      const scope = getScope();
      queryClient.setQueryData<SessionsCache>(listKey, (prev) =>
        startTurnRow(prev, {
          id,
          created: isPersisted ? null : scope,
          now: new Date().toISOString(),
        }),
      );
    } else if (wasRunning.current) {
      queryClient.setQueryData<SessionsCache>(listKey, (prev) =>
        patchSessionsCache(prev, (rows) =>
          rows.map((s) => (s.id === id ? { ...s, generating: false } : s)),
        ),
      );
      void queryClient.invalidateQueries({ queryKey: orgSessionsQueryKey(listOrgId) });
    }
    wasRunning.current = running;
  }, [running, id, isPersisted, listOrgId, filterSpaceId, getScope, queryClient]);

  // The server stops the turn (`POST …/stop`); its `turn_end` says so on the transcript. Every
  // stop path (button, Escape) lands here, so this is also where the message queue learns the
  // user stopped: its messages are then held, not sent.
  const [messageQueue] = useState(createMessageQueue);
  const onCancel = useCallback(async () => {
    messageQueue.markStopped();
    const current = getTransport();
    if (current) await stopSession(current, id).catch(() => {});
  }, [messageQueue, getTransport, id]);

  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage: convertChatMessage,
    isRunning: running,
    onNew,
    onCancel,
    adapters: { attachments },
  });

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <TurnResendProvider value={resend}>
        {/* The same tree with or without the banner: its slot is kept, so the thread never remounts. */}
        <div className="flex min-h-0 flex-1 flex-col">
          {transcript.status === "error" ? (
            <ConversationReadBanner onRetry={transcript.retry} retrying={transcript.retrying} />
          ) : null}
          <div className="min-h-0 flex-1">
            <Thread
              composerTools={composerTools}
              initialComposerDraft={initialComposerDraft}
              messageQueue={messageQueue}
            />
          </div>
        </div>
      </TurnResendProvider>
    </AssistantRuntimeProvider>
  );
}
