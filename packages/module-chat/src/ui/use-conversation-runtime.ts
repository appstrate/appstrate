// SPDX-License-Identifier: Apache-2.0

/**
 * An open conversation's sends and running state, over its transcript: what `ConversationInner`
 * draws. Apart from it so it is tested without a DOM.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useExternalStoreRuntime,
  type AppendMessage,
  type AssistantRuntime,
} from "@assistant-ui/react";
import type { MessageVersions } from "@appstrate/core/chat-contract";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useQueryClient } from "@tanstack/react-query";
import { useLatest } from "./use-latest.ts";
import { recordUploadResolutions } from "./upload.ts";
import { createMessageQueue, queuedAgain, textOfMessage } from "./message-queue.ts";
import { useChatHost } from "./runtime-context.ts";
import type { ChatTransport, SelectConversation, UploadFile } from "./runtime-context.ts";
import {
  patchSessionsCache,
  sessionQueryKey,
  orgSessionsQueryKey,
  sessionsQueryKey,
  showVersion,
  startTurnRow,
  stopSession,
  type SessionHistory,
  type SessionsCache,
} from "./sessions.ts";
import { setSessionAwaitingCreation } from "./session-creation.ts";
import { storedTranscriptQueryKey } from "./stored-conversation.ts";
import {
  agentReplyMessage,
  readEntriesAfter,
  sendTurn,
  submittedTurnOf,
  turnBody,
  type ConversationCreation,
  type TurnContent,
} from "./chat-route.ts";
import {
  convertChatMessage,
  createChatThread,
  headTurnOf,
  isStored,
  questionAnsweredBy,
  questionIn,
  questionsWaiting,
  type PendingTurn,
} from "./chat-thread.ts";
import { didSomethingSince, type ConversationPathActions } from "./conversation-path.ts";
import { LOST_ANSWER, answerWasLost, storedEntryOfTurn } from "./turn-retry.ts";
import { conversationRunning, useServerSaysIdle } from "./conversation-running.ts";
import { refusalCode, turnRefusalOf } from "@appstrate/shared-types/chat/turn-error";
import { useConversationScope, useConversationTurnCan } from "./conversation-scope.ts";
import { NO_MODEL_CHOICE } from "./model-choice.ts";
import type { ConversationModel } from "./use-conversation-model.ts";
import { getContextAllSpacesEnabled } from "./context-all-spaces-store.ts";
import { useOffersContextAllSpaces } from "./composer-panel.ts";
import { getInlineRunModelEnabled } from "./inline-run-model-store.ts";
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

/** How often a send that opens a new path waits for the message it follows to end, and how long each time. */
const IN_FLIGHT_TRIES = 5;
const IN_FLIGHT_WAIT_MS = 1_000;

/** What was sent from this page, with what sends it again. */
interface SentTurn extends PendingTurn {
  content: TurnContent;
  /** The last entry held when it first went out, "0" for none: a stored copy of it comes after. */
  after: string;
  /** The message another tab had answered the same question with. */
  answeredBy?: string;
  /** The transcript held it: gone from another path since, it is not shown for want of its entry. */
  seen?: true;
}

const isSeen = (turn: SentTurn, entries: TranscriptReading["entries"]) =>
  isStored(turn, entries) ||
  (turn.answeredBy !== undefined && entries.some((entry) => entry.turn_id === turn.answeredBy));

/** Sends once the message the conversation runs has ended: its `turn_end` shows just before it has. */
async function afterTurnInFlight<T>(send: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried++) {
    try {
      return await send();
    } catch (error) {
      if (refusalCode(error) !== "chat_turn_in_flight" || tried === IN_FLIGHT_TRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, IN_FLIGHT_WAIT_MS));
    }
  }
}

const namesOf = (parts: readonly UserPart[]) =>
  JSON.stringify(parts.flatMap((part) => (part.type === "file" ? [part.name] : [])));

export interface ConversationRuntimeProps {
  id: string;
  transport?: ChatTransport;
  isPersisted: boolean;
  onConversationChange?: SelectConversation;
  /** The host's uploader, which the conversation's attachment adapter stages files through. */
  uploadFile: UploadFile;
  /** The messages on screen that have several versions. */
  versions: readonly MessageVersions[];
  /** Server session row `generating`, from the list or the conversation; `undefined` = no row. */
  serverGenerating: boolean | undefined;
  transcript: TranscriptReading;
  /** The first send of a new conversation was accepted: the server holds it now. */
  onCreated: () => void;
  /** The skills a first turn creates the conversation with. */
  turnSkills: Pick<ConversationSkillsState, "takeForTurn">;
  /** What the turn being sent says of the conversation's model. */
  choiceForTurn: ConversationModel["choiceForTurn"];
  /** The origin space and limit the turn being sent creates the conversation with. */
  getCreation: () => ConversationCreation | undefined;
}

/** The conversation's runtime over its transcript, the resend of a refused turn, going back, and its queue. */
export function useConversationRuntime({
  id,
  transport,
  transcript,
  onCreated,
  isPersisted,
  onConversationChange,
  uploadFile,
  serverGenerating,
  versions,
  turnSkills,
  choiceForTurn,
  getCreation,
}: ConversationRuntimeProps) {
  const queryClient = useQueryClient();
  const { t, attachTarget } = useChatHost();
  const scope = useConversationScope();
  const { takeForTurn } = turnSkills;
  // Picked files are staged through the HOST uploader, into the caller's personal space, as
  // `upload://` parts the server materializes into files of the conversation.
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
  const { entries, live, reload } = transcript;
  const getEntries = useLatest(entries);
  const canWrite = useConversationTurnCan()("chat:write");

  // The version of a message on its way to the screen, until the transcript was read again: it may
  // hold another one, shown meanwhile in another tab.
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  const [failedSwitch, setFailedSwitch] = useState<string | null>(null);
  const getSwitchingTo = useLatest(switchingTo);
  // The last message on screen. Before one, and while another version is on its way, the server's.
  const headTurnId = useCallback((): string | null => {
    const shown = getSwitchingTo() === null ? headTurnOf(getEntries()) : null;
    const read = queryClient.getQueryData<SessionHistory | null>(sessionQueryKey(listOrgId, id));
    return shown ?? read?.head_turn_id ?? null;
  }, [getSwitchingTo, getEntries, queryClient, listOrgId, id]);

  // The messages sent from this page, shown until their stored entries arrive.
  const [pending, setPending] = useState<readonly SentTurn[]>([]);
  // A send is on its way to the server.
  const [sending, setSending] = useState(false);
  // The entry a turn runs since, until a `turn_end` follows it: the message of the last send the
  // server accepted, or the last entry held when a send found a turn running.
  const [awaitedSinceId, setAwaitedSinceId] = useState<string | null>(null);
  // Its end was seen: another version of the conversation may not hold it.
  if (awaitedSinceId !== null && !awaitsReply(entries, awaitedSinceId)) setAwaitedSinceId(null);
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

  if (pending.some((turn) => !turn.seen && isSeen(turn, entries))) {
    setPending(
      pending.map((turn) => (isSeen(turn, entries) ? { ...turn, seen: true as const } : turn)),
    );
  }
  const [buildThread] = useState(createChatThread);
  const messages = useMemo(
    () => buildThread({ entries, live, pending: pending.filter((turn) => !turn.seen), running }),
    [buildThread, entries, live, pending, running],
  );

  // A new version the server refused, of a message the thread shows no more: nothing to try again.
  const obsolete = pending.filter(
    ({ replaces, refusal }) =>
      replaces !== undefined &&
      refusal !== undefined &&
      !entries.some((entry) => entry.turn_id === replaces),
  );
  if (obsolete.length > 0) setPending(pending.filter((turn) => !obsolete.includes(turn)));

  // On the first message of a brand-new conversation, adopt its id into the URL (the server
  // creates the session on that same POST). `id` is stable across this navigation (ChatPage's
  // `??` keeps it once the URL holds it), so the thread never remounts under the send.
  const announced = useRef(isPersisted);
  // The server accepted a turn of this conversation: it exists, and its readers may read it.
  const confirmed = useRef(isPersisted);
  useEffect(() => () => setSessionAwaitingCreation(id, false), [id]);

  const [messageQueue] = useState(createMessageQueue);
  // An edited message's draft was handed to the composer: said there until the next send.
  const [draftKept, setDraftKept] = useState(false);
  // Read by callbacks the runtime itself is given.
  const runtimeRef = useRef<AssistantRuntime | null>(null);
  const getRuntime = useCallback(() => runtimeRef.current, []);
  // The turns on their way to the server: one send each at a time.
  const delivering = useRef(new Set<string>());
  const getPending = useLatest(pending);

  const readVersions = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: sessionQueryKey(listOrgId, id) }),
    [queryClient, listOrgId, id],
  );
  // The transcript goes on from the message `turnId`: read again, unless its own stream said so
  // first and it already was. Whether it holds that message then.
  const readUpTo = useCallback(
    async (turnId: string) => {
      const holds = (held: TranscriptReading["entries"]) =>
        held.some((entry) => entry.turn_id === turnId);
      return holds(getEntries()) || holds(await reload());
    },
    [getEntries, reload],
  );
  // The conversation shows another path than the one on screen: all of it is read again.
  const readPath = useCallback(() => {
    void reload();
    readVersions();
  }, [reload, readVersions]);

  // The server accepted the turn `localId` as the stored entry `userEntryId`.
  const accept = useCallback(
    (localId: string, userEntryId: string, creating: boolean) => {
      const current = getTransport();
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

  // Sends `turn` (already pending), as a fresh send would be computed now. With `reconcile`, the
  // stored transcript is read first: a send whose answer was lost may be stored.
  const deliver = useCallback(
    async (turn: SentTurn, reconcile: boolean) => {
      const { localId } = turn;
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
      // A plain message found a turn running: it waits for its end in the queue.
      const queues = turn.replaces === undefined && turn.answer === undefined;
      try {
        if (reconcile && queues) {
          const sentAfter = Number(turn.after);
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
        const send = () =>
          sendTurn(
            current,
            turnBody({
              id,
              content: {
                ...turn.content,
                ...(turn.replaces ? { replaces_turn_id: turn.replaces } : {}),
              },
              headTurnId: headTurnId(),
              model: choiceForTurn(creating),
              inlineRunsUseChatModel: getInlineRunModelEnabled(),
              contextAllSpaces: getOffersContextAllSpaces() && getContextAllSpacesEnabled(),
              skills: takeForTurn(),
              creation: getCreation(),
            }),
          );
        const answered = queues ? await send() : await afterTurnInFlight(send);
        if ("answered" in answered) {
          // Answered already: the recorded answer shows until the transcript brings it.
          const outcome = answered.answered;
          setPending((previous) =>
            previous.map((held) =>
              held.localId === localId && held.answer
                ? {
                    ...held,
                    answer: { ...held.answer, outcome },
                    answeredBy: answered.turn_id,
                  }
                : held,
            ),
          );
          setAwaitedSinceId(lastHeldId);
          return;
        }
        // The stored file each attachment became, so its chip opens before its entry arrives.
        recordUploadResolutions(answered.uploads);
        accept(localId, answered.user_entry_id, creating);
        if (turn.replaces !== undefined) {
          void readUpTo(answered.turn_id);
          readVersions();
        }
      } catch (error) {
        const refusal = turnRefusalOf(error) ?? LOST_ANSWER;
        const code = refusalCode(refusal);
        // Another turn took the conversation first (ended runs start one): the message waits for
        // its end in the queue. Not one whose answer was lost: that turn may be its own.
        if (!reconcile && queues && turn.append && code === "chat_turn_in_flight") {
          setPending((previous) => previous.filter((held) => held.localId !== localId));
          messageQueue.putBack(queuedAgain(turn.append));
          setAwaitedSinceId(lastHeldId);
          return;
        }
        setPending((previous) =>
          previous.map((held) => (held.localId === localId ? { ...held, refusal } : held)),
        );
        if (code === "chat_head_moved") readPath();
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
      choiceForTurn,
      getCreation,
      messageQueue,
      headTurnId,
      readUpTo,
      readVersions,
      readPath,
    ],
  );

  const send = useCallback(
    async (said: Omit<SentTurn, "userEntryId" | "after">) => {
      const entries = getEntries();
      const turn: SentTurn = {
        ...said,
        userEntryId: null,
        after: entries[entries.length - 1]?.id ?? "0",
      };
      // A refused send is replaced by the next one.
      setPending((previous) => [
        ...previous.filter((held) => held.refusal === undefined && !held.seen),
        turn,
      ]);
      setDraftKept(false);
      await deliver(turn, false);
    },
    [getEntries, deliver],
  );

  const onNew = useCallback(
    (append: AppendMessage) => {
      const localId = crypto.randomUUID();
      const { message, parts } = submittedTurnOf(append, localId);
      return send({ localId, parts, content: { message }, append });
    },
    [send],
  );

  const getMessages = useLatest(messages);
  // The message `turnId` as the person wrote it, or the question it answers on its card.
  const saidBy = useCallback(
    (turnId: string): Pick<PendingTurn, "parts" | "answer"> | null => {
      for (const message of getMessages()) {
        if (message.role === "user" && message.turnId === turnId) return { parts: message.parts };
      }
      const { asking, question } = questionAnsweredBy(getMessages(), turnId) ?? {};
      if (!asking?.turnId || !question?.outcome) return null;
      const { callId, outcome } = question;
      return { parts: [], answer: { turnId: asking.turnId, callId, outcome } };
    },
    [getMessages],
  );

  const keepDraft = useCallback<ConversationPathActions["keepDraft"]>(
    ({ text, attachments }) => {
      const composer = getRuntime()?.thread.composer;
      const files = attachments.map(({ id: uri, name }) => ({
        type: "file" as const,
        uri,
        mime_type: "",
        name,
      }));
      const parts = [{ type: "text" as const, content: text }, ...files];
      // The thread left the message because this very text took its place, with these very files.
      const names = namesOf(parts);
      const same = getEntries().filter(
        (entry) =>
          entry.kind === "message" && entry.role === "user" && namesOf(entry.parts) === names,
      );
      if (!composer || storedEntryOfTurn(same, parts, new Set()) !== null) return;
      // Beside what the composer already holds.
      composer.setText([composer.getState().text, text].filter((part) => part.trim()).join("\n\n"));
      for (const attachment of attachments) void composer.addAttachment(attachment).catch(() => {});
      setDraftKept(true);
    },
    [getRuntime, getEntries],
  );

  const onEdit = useCallback(
    async (append: AppendMessage) => {
      const edited = getMessages().find((message) => message.id === append.sourceId);
      if (edited?.role !== "user" || edited.turnId === null) {
        // Its files were on their way when the thread left it.
        keepDraft({ text: textOfMessage(append), attachments: append.attachments ?? [] });
        return;
      }
      const localId = crypto.randomUUID();
      const { message, parts } = submittedTurnOf(append, localId);
      await send({ localId, parts, replaces: edited.turnId, content: { message }, append });
    },
    [getMessages, send, keepDraft],
  );

  const tryAgain = useCallback(
    (turnId: string) => {
      const said = saidBy(turnId);
      if (!said) return;
      void send({ ...said, localId: crypto.randomUUID(), replaces: turnId, content: {} });
    },
    [saidBy, send],
  );

  const answer = useCallback<ConversationPathActions["answer"]>(
    (turnId, callId, outcome) => {
      const [question] = getMessages().flatMap((message) =>
        message.role === "assistant" && message.turnId === turnId
          ? (questionIn(message, callId) ?? [])
          : [],
      );
      if (!question) return;
      const { answeredBy, run } = question;
      const localId = crypto.randomUUID();
      void send({
        localId,
        parts: [],
        answer: { turnId, callId, outcome },
        content: run
          ? { message: agentReplyMessage(localId, { runId: run.id, ...outcome }) }
          : { answer: { turn_id: turnId, call_id: callId, ...outcome } },
        ...(answeredBy ? { replaces: answeredBy } : {}),
      });
    },
    [getMessages, send],
  );

  const show = useCallback(
    async (turnId: string) => {
      const current = getTransport();
      if (!current) return;
      const head = headTurnId();
      setSwitchingTo(turnId);
      setFailedSwitch(null);
      try {
        const path = await showVersion(current, id, { turnId, headTurnId: head });
        queryClient.setQueryData<SessionHistory | null>(
          sessionQueryKey(current.orgId, id),
          (read) => read && { ...read, ...path },
        );
        // Overtaken in another tab: the answer's versions are not those on screen.
        if (!(await readUpTo(turnId))) readVersions();
      } catch (error) {
        // The thread is not what the person saw: they choose again on what it now is.
        if (refusalCode(error) === "chat_head_moved") readPath();
        else setFailedSwitch(turnId);
      } finally {
        setSwitchingTo(null);
      }
    },
    [getTransport, headTurnId, id, queryClient, readUpTo, readVersions, readPath],
  );

  const dismiss = useCallback(
    (localId: string) =>
      setPending((previous) => previous.filter((turn) => turn.localId !== localId)),
    [],
  );
  const didSince = useCallback(
    (turnId: string) => didSomethingSince(getMessages(), turnId),
    [getMessages],
  );

  // « Réessayer » on a refused send: the same turn again, under the same message. A send whose
  // answer was lost is first looked up in the stored transcript.
  const resend = useCallback(
    (localId: string) => {
      const refused = getPending().find((turn) => turn.localId === localId);
      if (refused?.refusal === undefined) return;
      setPending((previous) =>
        previous.map((turn) => (turn.localId === localId ? { ...turn, refusal: undefined } : turn)),
      );
      void deliver(refused, answerWasLost(refused.refusal));
    },
    [getPending, deliver],
  );

  useEffect(() => {
    publishLiveConversation(id, { messages, running });
  }, [id, messages, running]);
  useEffect(() => () => withdrawLiveConversation(id), [id]);
  // LOCAL-FIRST sidebar state: the server's round trip (NOTIFY → SSE → refetch) would leave the
  // spinner blind for seconds. A turn that starts patches this conversation's row, or creates it
  // for one the server does not hold yet, at the top (the list is updatedAt-desc). Once it settles
  // the spinner goes off, and one invalidation reads the title, the unread mark and the timestamp.
  const wasRunning = useRef(false);
  useEffect(() => {
    const listKey = sessionsQueryKey(listOrgId, filterSpaceId);
    if (running) {
      const scope = getScope();
      queryClient.setQueryData<SessionsCache>(listKey, (prev) =>
        startTurnRow(prev, {
          id,
          created: isPersisted
            ? null
            : { ...scope, model: { ...NO_MODEL_CHOICE, ...choiceForTurn(true) } },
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
  }, [running, id, isPersisted, listOrgId, filterSpaceId, getScope, choiceForTurn, queryClient]);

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
    onEdit,
    onCancel,
    adapters: { attachments },
  });
  useLayoutEffect(() => {
    runtimeRef.current = runtime;
  }, [runtime]);
  const asked = questionsWaiting(messages);
  const path = useMemo(
    (): ConversationPathActions => ({
      versions,
      locked: running || switchingTo !== null || !canWrite,
      switchingTo,
      failedSwitch,
      show: (turnId) => void show(turnId),
      tryAgain,
      answer,
      resend,
      dismiss,
      keepDraft,
      draftKept,
      asked,
      didSince,
    }),
    [
      versions,
      running,
      switchingTo,
      canWrite,
      failedSwitch,
      show,
      tryAgain,
      answer,
      resend,
      dismiss,
      keepDraft,
      draftKept,
      asked,
      didSince,
    ],
  );
  return { runtime, messageQueue, path };
}
