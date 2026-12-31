// SPDX-License-Identifier: Apache-2.0

/**
 * An open conversation's sends and running state, over its transcript: what `ConversationInner`
 * draws. Apart from it so it is tested without a DOM.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useExternalStoreRuntime, type AppendMessage } from "@assistant-ui/react";
import type { MessageVersions } from "@appstrate/core/chat-contract";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { isWritten, moveAbove, type Draft } from "@appstrate/ui/composer/drafts";
import { renewed } from "@appstrate/ui/composer/uploads";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import { useQueryClient } from "@tanstack/react-query";
import { useLatest } from "./use-latest.ts";
import { recordUploadResolutions } from "./upload.ts";
import { createMessageQueue, draftOf, queuedAgain } from "./message-queue.ts";
import { useChatHost } from "./runtime-context.ts";
import type { ChatTransport, SelectConversation } from "./runtime-context.ts";
import {
  assistantOnly,
  patchSessionsCache,
  sessionQueryKey,
  orgSessionsQueryKey,
  sessionsQueryKey,
  showVersion,
  startTurnRow,
  stopSession,
  type ReadConversation,
  type SessionHistory,
  type SessionsCache,
} from "./sessions.ts";
import { setSessionAwaitingCreation } from "./session-creation.ts";
import { storedTranscriptQueryKey } from "./stored-conversation.ts";
import {
  readEntriesAfter,
  resumeOf,
  sendTurn,
  submittedTurnOf,
  turnBody,
  type ConversationCreation,
  type TurnContent,
} from "./chat-route.ts";
import {
  answerIn,
  convertChatMessage,
  createChatThread,
  headTurnOf,
  isStored,
  placeLeft,
  questionsWaiting,
  settledBy,
  type PendingTurn,
} from "./chat-thread.ts";
import { didSomethingSince, type ConversationPathActions } from "./conversation-path.ts";
import { offersRetry } from "./turn-error-state.ts";
import { LOST_ANSWER, answerWasLost, saidIn, storedEntryOf, wordsOf } from "./turn-retry.ts";
import { editDraftKey } from "./use-message-edit.ts";
import { conversationRunning, useServerSaysIdle } from "./conversation-running.ts";
import { refusalCode, turnRefusalOf } from "@appstrate/shared-types/chat/turn-error";
import { useConversationScope, useConversationTurnCan } from "./conversation-scope.ts";
import { NO_MODEL_CHOICE } from "./model-choice.ts";
import { modelsQueryKey } from "./models-data.ts";
import type { ConversationModel } from "./use-conversation-model.ts";
import { getContextAllSpacesEnabled } from "./context-all-spaces-store.ts";
import { useOffersContextAllSpaces } from "./composer-panel.ts";
import { getInlineRunModelEnabled } from "./inline-run-model-store.ts";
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
  /** The transcript held it: gone from another path since, it is not shown for want of its entry. */
  seen?: true;
}

/** A message that follows the others: neither another version of one nor the answer to a question. */
const isPlain = ({ replaces, content }: SentTurn) =>
  replaces === undefined && content.answer === undefined;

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

/** What `draft` says, to be looked for among the stored entries. */
const writtenOf = ({ text, files }: Draft) => ({ text, files: files.map(({ source }) => source) });

/** What a box gets back of the message `append`: a connect card's was written by nobody. */
const writtenIn = (append: Parameters<typeof submittedTurnOf>[0]) =>
  resumeOf(append) ? { text: "" } : draftOf(submittedTurnOf(append, "").parts);

/** The page's draft of a sent message, until the server holds it. */
const sentDraftKey = (localId: string) => `sent:${localId}`;

/** The page's draft of a conversation that holds nothing yet. */
export const NEW_DRAFT_KEY = "new";

/** The page's draft a send of the conversation `id` goes back to; an answer has none of its own. */
const boxOf = ({ append, replaces }: SentTurn, id: string) =>
  append && replaces !== undefined ? editDraftKey(replaces) : id;

export interface ConversationRuntimeProps {
  id: string;
  transport?: ChatTransport;
  isPersisted: boolean;
  onConversationChange?: SelectConversation;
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
  serverGenerating,
  versions,
  turnSkills,
  choiceForTurn,
  getCreation,
}: ConversationRuntimeProps) {
  const queryClient = useQueryClient();
  const { drafts, uploads } = useChatHost();
  const scope = useConversationScope();
  const { takeForTurn } = turnSkills;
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
    const read = queryClient.getQueryData<ReadConversation | null>(sessionQueryKey(listOrgId, id));
    return shown ?? assistantOnly(read)?.head_turn_id ?? null;
  }, [getSwitchingTo, getEntries, queryClient, listOrgId, id]);

  // The messages sent from this page, shown until their stored entries arrive.
  const [pending, setPending] = useState<readonly SentTurn[]>([]);
  // A send is on its way to the server.
  const [sending, setSending] = useState(false);
  // The entry a turn runs since, until a `turn_end` follows it: the message of the last send the
  // server accepted, or the last entry held when a send found a turn running or one opened by itself.
  const [awaitedSinceId, setAwaitedSinceId] = useState<string | null>(null);
  const [held, setHeld] = useState(entries);
  if (held !== entries) {
    setHeld(entries);
    // Ended runs start a turn: it runs as soon as it opens, before the server's row says so.
    const last = held[held.length - 1];
    if (last && !endsOpen(held) && endsOpen(entries) && entries.includes(last))
      setAwaitedSinceId(last.id);
    // It ended, or the server took back the message it answered: a refusal leaves nothing of it.
    if (endsOpen(held) && !endsOpen(entries)) setAwaitedSinceId(null);
  }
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

  if (pending.some((turn) => !turn.seen && isStored(turn, entries))) {
    setPending(
      pending.map((turn) => (isStored(turn, entries) ? { ...turn, seen: true as const } : turn)),
    );
  }
  const [buildThread] = useState(createChatThread);
  const messages = useMemo(
    () => buildThread({ entries, live, pending: pending.filter((turn) => !turn.seen), running }),
    [buildThread, entries, live, pending, running],
  );

  // On the first message of a brand-new conversation, adopt its id into the URL (the server
  // creates the session on that same POST). `id` is stable across this navigation (ChatPage's
  // `??` keeps it once the URL holds it), so the thread never remounts under the send.
  const announced = useRef(isPersisted);
  // The server accepted a turn of this conversation: it exists, and its readers may read it.
  const confirmed = useRef(isPersisted);
  useEffect(() => () => setSessionAwaitingCreation(id, false), [id]);

  const [messageQueue] = useState(createMessageQueue);
  // What was written in a place the thread left was handed to the composer: said there until the next send.
  const [draftKept, setDraftKept] = useState(false);
  const [draftKey, setDraftKey] = useState(isPersisted ? id : NEW_DRAFT_KEY);
  const getDraftKey = useLatest(draftKey);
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

  const dismiss = useCallback(
    (localId: string) => {
      drafts.end(sentDraftKey(localId));
      setPending((previous) => previous.filter((turn) => turn.localId !== localId));
    },
    [drafts],
  );

  const keepDraft = useCallback<ConversationPathActions["keepDraft"]>(
    (kept) => {
      const from = "from" in kept ? kept.from : `kept:${id}`;
      if ("text" in kept) {
        drafts.put(from, kept);
        for (const { localId, refusal, parts, after } of getPending()) {
          if (refusal === undefined || answerIn(parts)?.runId !== kept.runId) continue;
          drafts.follow(from, after);
          dismiss(localId);
        }
      }
      const draft = drafts.get(from);
      // Said already, since it was sent, or in the message that took the place of the one edited.
      const after = draft.after ?? ("from" in kept ? "0" : null);
      if (!isWritten(draft) || (after && storedEntryOf(getEntries(), writtenOf(draft), after)))
        return drafts.end(from);
      drafts.move(from, getDraftKey());
      setDraftKept(true);
    },
    [id, drafts, getDraftKey, getEntries, getPending, dismiss],
  );

  // Given back for want of an answer, it was stored all the same.
  useEffect(() => {
    const draft = drafts.get(draftKey);
    if (draft.after === null) return;
    if (storedEntryOf(entries, writtenOf(draft), draft.after) !== null) drafts.end(draftKey);
  }, [drafts, draftKey, entries]);

  // The server accepted the turn `localId` as the stored entry `userEntryId`.
  const accept = useCallback(
    (localId: string, userEntryId: string) => {
      const current = getTransport();
      drafts.end(sentDraftKey(localId));
      setPending((previous) =>
        previous.map((held) =>
          held.localId === localId ? { ...held, userEntryId, refusal: undefined } : held,
        ),
      );
      setAwaitedSinceId(userEntryId);
      if (current && !confirmed.current) {
        confirmed.current = true;
        // A reader enabled after an earlier refusal cached "no such conversation".
        void queryClient.invalidateQueries({ queryKey: sessionQueryKey(current.orgId, id) });
        void queryClient.invalidateQueries({
          queryKey: storedTranscriptQueryKey(current.orgId, id),
        });
        onCreated();
      }
    },
    [getTransport, queryClient, id, onCreated, drafts],
  );

  // Which of `held` is what `turn` sent, not one that another send was accepted as.
  const entryOf = useCallback(
    (turn: SentTurn, held: readonly unknown[]) => {
      const others = new Set<unknown>(getPending().map(({ userEntryId }) => userEntryId));
      const own = held.filter((entry) => !others.has(asRecordOrNull(entry)?.id));
      return storedEntryOf(own, saidIn(turn.parts), turn.after);
    },
    [getPending],
  );
  // The stored entry of a send whose answer was lost; `null` too when it cannot be read.
  const findStored = useCallback(
    async (turn: SentTurn) => {
      const current = getTransport();
      if (!current) return null;
      const known = getEntries();
      // A new version cut there the path the server reads.
      const cut = known.findIndex((entry) => entry.turn_id === turn.replaces);
      const lastKnownId = known[(cut === -1 ? known.length : cut) - 1]?.id ?? null;
      const unseen = await readEntriesAfter(current, id, lastKnownId).catch(() => []);
      return entryOf(turn, [...known, ...unseen]);
    },
    [getTransport, getEntries, entryOf, id],
  );
  // What was refused, as the transcript moves. In a microtask: the thread draws it one commit later,
  // and a place it left hands over first what it holds.
  useEffect(
    () =>
      queueMicrotask(() => {
        for (const turn of pending) {
          const { localId, append, replaces, refusal } = turn;
          if (refusal === undefined) continue;
          const storedId = answerWasLost(refusal) ? entryOf(turn, entries) : null;
          if (storedId !== null) accept(localId, storedId);
          else if (placeLeft(turn, entries)) {
            keepDraft({
              from: append && replaces ? editDraftKey(replaces) : sentDraftKey(localId),
            });
            dismiss(localId);
          }
        }
      }),
    [pending, entries, entryOf, accept, keepDraft, dismiss],
  );

  // Its reader left: a send refused from then on has no thread to stay in.
  const left = useRef(false);
  // What the send `turn` said goes back to its box, above what is written there.
  const giveBack = useCallback(
    (turn: SentTurn) => moveAbove(drafts, sentDraftKey(turn.localId), boxOf(turn, id)),
    [id, drafts],
  );
  // What becomes of the sends that `ended` once its reader left; an accepted one has no copy to move.
  const settle = useCallback(
    async (ended: readonly SentTurn[]) => {
      for (const turn of ended) {
        const storedId = answerWasLost(turn.refusal) ? await findStored(turn) : null;
        if (storedId === null) giveBack(turn);
        else accept(turn.localId, storedId);
        delivering.current.delete(turn.localId);
      }
      // A conversation the server never held is not opened again: its box is that of a new one,
      // where nothing is followed.
      if (!confirmed.current && delivering.current.size === 0) {
        moveAbove(drafts, id, NEW_DRAFT_KEY);
        drafts.follow(NEW_DRAFT_KEY, null);
      }
    },
    [id, drafts, findStored, giveBack, accept],
  );
  // In a layout effect: the next page opens with what goes back to its box.
  useLayoutEffect(() => {
    left.current = false;
    const underWay = delivering.current;
    // What waits in the queue, kept with the drafts: it ends with them.
    const queued = `queue:${id}`;
    const stopKeeping = messageQueue.subscribe(() => {
      drafts.end(queued);
      for (const { text, append } of messageQueue.getSnapshot().items)
        drafts.put(queued, append ? writtenIn(append) : { text });
    });
    return () => {
      stopKeeping();
      left.current = true;
      // Below what was given back, which alone has a date there, and above the rest.
      if (drafts.get(id).after === null) moveAbove(drafts, queued, id);
      else drafts.move(queued, id);
      // Not by their refusal: it may not be drawn yet.
      void settle(getPending().filter(({ localId }) => !underWay.has(localId)));
    };
  }, [id, drafts, messageQueue, getPending, settle]);

  // Sends `turn` (already pending), as a fresh send would be computed now.
  const deliver = useCallback(
    async (given: SentTurn) => {
      const { localId } = given;
      const sent = sentDraftKey(localId);
      let turn = given;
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
      const lost = answerWasLost(turn.refusal);
      try {
        const storedId = lost ? await findStored(turn) : null;
        if (storedId !== null) return accept(localId, storedId);
        if (turn.append?.attachments?.length) {
          const said = await renewed({ parts: turn.parts, content: turn.content }, uploads.live);
          turn = { ...turn, ...said };
          setPending((previous) =>
            previous.map((held) => (held.localId === localId ? { ...held, ...said } : held)),
          );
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
        const answered = isPlain(turn) ? await send() : await afterTurnInFlight(send);
        if ("answered" in answered) {
          // Answered already: this one shows until the transcript brings the one that was kept.
          const kept = JSON.stringify(answered.answered);
          if (kept === JSON.stringify(answerIn(turn.parts)?.reply)) drafts.end(sent);
          else keepDraft({ from: sent });
          setAwaitedSinceId(lastHeldId);
          void readUpTo(answered.turn_id).then(() => dismiss(localId));
          return;
        }
        // The stored file each attachment became, so its chip opens before its entry arrives.
        recordUploadResolutions(answered.uploads);
        accept(localId, answered.user_entry_id);
        if (turn.replaces !== undefined) {
          void readUpTo(answered.turn_id);
          readVersions();
        }
      } catch (error) {
        const refusal = turnRefusalOf(error) ?? LOST_ANSWER;
        const code = refusalCode(refusal);
        const inFlight = code === "chat_turn_in_flight";
        // Its answer was lost: that turn may be its own.
        const storedId = lost && inFlight ? await findStored(turn) : null;
        if (storedId !== null) return accept(localId, storedId);
        // Another turn took the conversation first (ended runs start one): the message waits for
        // its end in the queue.
        if (inFlight && !lost && !left.current && isPlain(turn) && turn.append) {
          dismiss(localId);
          messageQueue.putBack(queuedAgain(turn.append));
          setAwaitedSinceId(lastHeldId);
          return;
        }
        setPending((previous) =>
          previous.map((held) => (held.localId === localId ? { ...held, refusal } : held)),
        );
        // What waits follows it: its person says when.
        messageQueue.hold();
        const box = drafts.get(boxOf(turn, id));
        if (left.current) await settle([{ ...turn, refusal }]);
        // Its question takes no answer any more: the person's own words go to the composer.
        else if (settledBy(refusal)) keepDraft({ from: sent });
        // An answer stays on its card, and a box that holds something as it is.
        else if (turn.append && !isWritten(box) && (turn.replaces || !offersRetry(refusal)))
          giveBack(turn);
        if (code === "chat_head_moved") readPath();
        // The row still says what this send marked it (the effect below).
        void queryClient.invalidateQueries({ queryKey: orgSessionsQueryKey(listOrgId) });
        // The model it named may be served no more.
        void queryClient.invalidateQueries({ queryKey: modelsQueryKey(listOrgId) });
      } finally {
        delivering.current.delete(localId);
        setSending(false);
        if (creating) setSessionAwaitingCreation(id, false);
      }
    },
    [
      id,
      queryClient,
      listOrgId,
      getTransport,
      getEntries,
      accept,
      findStored,
      onConversationChange,
      getOffersContextAllSpaces,
      takeForTurn,
      choiceForTurn,
      getCreation,
      messageQueue,
      headTurnId,
      keepDraft,
      dismiss,
      readUpTo,
      readVersions,
      readPath,
      uploads,
      drafts,
      giveBack,
      settle,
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
      if (!turn.again) {
        const sent = sentDraftKey(turn.localId);
        drafts.put(sent, turn.append ? writtenIn(turn.append) : saidIn(turn.parts));
        drafts.follow(sent, turn.after);
      }
      const words = wordsOf(draftOf(turn.parts));
      // A refused send leaves the thread for its box as the next one comes, unless that one says
      // the same; an answer is still on its card.
      for (const held of getPending()) {
        if (held.refusal === undefined) continue;
        if (held.append && wordsOf(draftOf(held.parts)) !== words) giveBack(held);
        else drafts.end(sentDraftKey(held.localId));
      }
      setPending((previous) => [
        ...previous.filter((held) => held.refusal === undefined && !held.seen),
        turn,
      ]);
      setDraftKept(false);
      // One draw for both: between the two the field would show another draft, and lose its caret.
      if (getDraftKey() === NEW_DRAFT_KEY) {
        drafts.move(NEW_DRAFT_KEY, id);
        setDraftKey(id);
      }
      await deliver(turn);
    },
    [getEntries, getPending, deliver, giveBack, getDraftKey, drafts, id],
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
  const onEdit = useCallback(
    async (append: AppendMessage) => {
      const edited = getMessages().find((message) => message.id === append.sourceId);
      if (edited?.role !== "user" || edited.turnId === null) return;
      const localId = crypto.randomUUID();
      const { message, parts } = submittedTurnOf(append, localId);
      await send({ localId, parts, replaces: edited.turnId, content: { message }, append });
    },
    [getMessages, send],
  );

  const tryAgain = useCallback(
    (turnId: string) => {
      const said = getMessages().find(
        (message) => message.role === "user" && message.turnId === turnId,
      );
      if (said?.role !== "user") return;
      void send({
        localId: crypto.randomUUID(),
        parts: said.parts,
        replaces: turnId,
        again: true,
        content: {},
      });
    },
    [getMessages, send],
  );

  const answer = useCallback<ConversationPathActions["answer"]>(
    (given, replaces) => {
      const { runId, reply } = given;
      void send({
        localId: crypto.randomUUID(),
        parts: [given],
        content: { answer: { runId, ...reply } },
        ...(replaces ? { replaces } : {}),
      });
    },
    [send],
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
      void deliver(refused);
    },
    [getPending, deliver],
  );

  const whole = transcript.status === "ready";
  useEffect(() => {
    publishLiveConversation(id, { messages, whole });
  }, [id, messages, whole]);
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
    messageQueue.hold();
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
  });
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
  return { runtime, messageQueue, path, draftKey };
}
