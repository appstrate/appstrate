// SPDX-License-Identifier: Apache-2.0

/**
 * An open conversation's sends and running state, over its transcript: what `ConversationInner`
 * draws. Apart from it so it is tested without a DOM.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useExternalStoreRuntime, type AppendMessage } from "@assistant-ui/react";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useQueryClient } from "@tanstack/react-query";
import { useLatest } from "./use-latest.ts";
import { recordUploadResolutions } from "./upload.ts";
import { createMessageQueue, queuedAgain } from "./message-queue.ts";
import { useChatHost } from "./runtime-context.ts";
import type { ChatTransport, SelectConversation, UploadFile } from "./runtime-context.ts";
import {
  patchSessionsCache,
  sessionQueryKey,
  orgSessionsQueryKey,
  sessionsQueryKey,
  startTurnRow,
  stopSession,
  type SessionsCache,
} from "./sessions.ts";
import { setSessionAwaitingCreation } from "./session-creation.ts";
import { storedTranscriptQueryKey } from "./stored-conversation.ts";
import {
  readEntriesAfter,
  sendTurn,
  submittedTurnOf,
  turnBody,
  type ConversationCreation,
  type SubmittedTurn,
} from "./chat-route.ts";
import { convertChatMessage, createChatThread, type PendingTurn } from "./chat-thread.ts";
import { LOST_ANSWER, answerWasLost, storedEntryOfTurn } from "./turn-retry.ts";
import { conversationRunning, useServerSaysIdle } from "./conversation-running.ts";
import { refusalCode, turnRefusalOf } from "../turn-error.ts";
import { useConversationScope } from "./conversation-scope.ts";
import {
  attachConversation,
  getCompatibleGenerationSettings,
  getSelectedModel,
} from "./model-store.ts";
import { getContextAllSpacesEnabled } from "./context-all-spaces-store.ts";
import { useOffersContextAllSpaces } from "./composer-panel.ts";
import { getInlineRunModelEnabled } from "./inline-run-model-store.ts";
import { latestTurnModelId } from "./turn-model.ts";
import { createChatAttachmentAdapter } from "./attachment-adapter.ts";
import { publishLiveConversation, withdrawLiveConversation } from "./live-conversation.ts";
import type { ConversationSkillsState } from "./use-conversation-skills.ts";

/** The turn running since entry `sinceId` has not ended yet. */
function awaitsReply(entries: TranscriptReading["entries"], sinceId: string | null): boolean {
  if (sinceId === null) return false;
  const after = Number(sinceId);
  return !entries.some(
    (entry) => entry.kind === "step" && entry.type === "turn_end" && Number(entry.id) > after,
  );
}

/** The transcript ends on a turn no `turn_end` closed. */
function endsOpen(entries: TranscriptReading["entries"]): boolean {
  const last = entries[entries.length - 1];
  return last !== undefined && !(last.kind === "step" && last.type === "turn_end");
}

export interface ConversationRuntimeProps {
  id: string;
  transport?: ChatTransport;
  isPersisted: boolean;
  onConversationChange?: SelectConversation;
  /** The host's uploader, which the conversation's attachment adapter stages files through. */
  uploadFile: UploadFile;
  /** Server session row `generating`, from the list or the conversation; `undefined` = no row. */
  serverGenerating: boolean | undefined;
  transcript: TranscriptReading;
  /** The first send of a new conversation was accepted: the server holds it now. */
  onCreated: () => void;
  /** The skills a first turn creates the conversation with. */
  turnSkills: Pick<ConversationSkillsState, "takeForTurn">;
  /** The origin space and limit the turn being sent creates the conversation with. */
  getCreation: () => ConversationCreation | undefined;
}

/** The conversation's runtime over its transcript, the resend of a refused turn, and its queue. */
export function useConversationRuntime({
  id,
  transport,
  transcript,
  onCreated,
  isPersisted,
  onConversationChange,
  uploadFile,
  serverGenerating,
  turnSkills,
  getCreation,
}: ConversationRuntimeProps) {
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
  // The entry a turn runs since, until a `turn_end` follows it: the message of the last send the
  // server accepted, or the last entry held when a send found a turn running.
  const [awaitedSinceId, setAwaitedSinceId] = useState<string | null>(null);
  // Running while a send is out, while the reply to an accepted one has not ended, while the
  // model writes, and while the server says a turn it did not get from this page runs.
  const serverSaysIdle = useServerSaysIdle(serverGenerating, sending, transcript);
  const running = conversationRunning({
    sending,
    awaitingReply: awaitsReply(entries, awaitedSinceId),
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
  const sentTurns = useRef(
    new Map<string, { append: AppendMessage; turn: SubmittedTurn; after: string | null }>(),
  );
  const [messageQueue] = useState(createMessageQueue);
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
      setAwaitedSinceId(userEntryId);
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
      const held = getEntries();
      const lastHeldId = held[held.length - 1]?.id ?? "0";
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
        const sent = sentTurns.current.get(localId);
        // Another turn took the conversation first (ended runs start one): the message waits for
        // its end in the queue. Not one whose answer was lost: that turn may be its own.
        if (sent && !reconcile && refusalCode(refusal) === "chat_turn_in_flight") {
          sentTurns.current.delete(localId);
          setPending((previous) => previous.filter((held) => held.localId !== localId));
          messageQueue.putBack(queuedAgain(sent.append));
          setAwaitedSinceId(lastHeldId);
          return;
        }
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
      messageQueue,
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
      sentTurns.current.set(localId, { append, turn, after: held[held.length - 1]?.id ?? null });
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
  return { runtime, messageQueue, resend };
}
