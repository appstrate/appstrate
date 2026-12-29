// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation's transcript as the thread draws it: its entries grouped into user messages and
 * the replies that answer them ({@link createChatThread}), and each of those as an assistant-ui
 * message ({@link convertChatMessage}, the external store's `convertMessage`). Pure, no React.
 *
 * A reply is every entry between a user message and the `turn_end` step that closes its turn:
 * the assistant messages, the tool responses, the steps. Entries with no user message before
 * them since the last `turn_end` (a run's notice) are a reply of their own. A message the model
 * is still writing joins the reply left open.
 *
 * A question is a card of the reply that asked it ({@link QuestionState}), the assistant's or that of
 * an agent it launched. The answer given on it is a message of the person like any other, made of one
 * `agent_answer` part: stored as such for an agent's, as the tool entry that opens the next message
 * for the assistant's.
 *
 * A reply is drawn by the shared transcript renderer, off its items ({@link replyItems}); its
 * assistant-ui content holds one part per item, in the same order, so a text item, or an agent's
 * answer shown as it is, renders through assistant-ui's part at the same index (markdown, copy).
 */

import {
  getExternalStoreMessages,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import {
  PROPOSAL_ANSWERED_REASON,
  RUNS_ENDED_REASON,
  type AgentAnswerPart,
  type PublicTranscriptEntry,
} from "@appstrate/core/transcript";
import { AGENT_PROMPT_PART_TYPE } from "@appstrate/core/chat-message";
import type { LiveTranscriptMessage } from "@appstrate/ui/transcript/state";
import {
  agentAnswerText,
  neverAsked,
  transcriptItems,
  type StepEntry,
  type TranscriptItem,
  type UserPart,
} from "@appstrate/ui/transcript/rows";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import {
  askedQuestions,
  questionOutcome,
  type AskedQuestion,
  type QuestionOutcome,
  type QuestionReply,
} from "@appstrate/core/question";
import { refusalCode } from "@appstrate/shared-types/chat/turn-error";
import { shownRunOf } from "./run-events.ts";
import { isNoticeTurn, parseTurnEnd, turnFailed, type ChatTurnEnd } from "./turn-end.ts";
import { storedEntryOfTurn } from "./turn-retry.ts";

/** How far a question to the person is: the assistant's, or one of an agent it launched. */
export interface QuestionState {
  /** The run that asked: the message, or the agent's. */
  runId: string;
  /**
   * `waiting`: the message that asked still runs; `answered`: by a message of this thread;
   * `elsewhere`: without one; `closed`: nobody can answer any more, the message that asked was stopped
   * or failed, or another followed it. The transcript does not say that a run was abandoned, or
   * answered elsewhere: the card of an agent's reads its row too, and the refusal of an answer tells
   * the rest.
   */
  phase: "waiting" | "open" | "answered" | "elsewhere" | "closed";
  /** The answer given on its card. */
  reply?: QuestionReply | undefined;
  /** The answer the server refused. */
  refused?: PendingTurn;
}

export interface UserThreadMessage {
  id: string;
  role: "user";
  /** The message of the wire it opens; `null` until the server holds it. */
  turnId: string | null;
  parts: readonly UserPart[];
  /** Another version of this message, which the server refused. */
  refused?: PendingTurn;
}

export interface AssistantThreadMessage {
  id: string;
  role: "assistant";
  /** The message of the wire it answers; `null` before its first entry. */
  turnId: string | null;
  /** The question it ends on. */
  question?: QuestionState;
  /** Those its agents ended on, for the person to answer. */
  agentQuestions?: readonly QuestionState[];
  /** The reply's assistant messages, tool responses and steps, in order. */
  entries: readonly PublicTranscriptEntry[];
  /** What the model is writing now. */
  live: readonly LiveTranscriptMessage[];
  /** How the turn ended; `null` while it runs, or for a run that is no message, which nothing closes. */
  end: ChatTurnEnd | null;
  /** The reply is still being written. */
  running: boolean;
  /** The send the server refused: no turn started. */
  refused?: PendingTurn;
}

export type ChatThreadMessage = UserThreadMessage | AssistantThreadMessage;

/** What was sent from this page: shown until its stored entry arrives. */
export interface PendingTurn {
  localId: string;
  /** What the person wrote, or answered on a card. */
  parts: readonly UserPart[];
  /** The message this is another version of: it and all that follows it leave the thread. */
  replaces?: string;
  /** The message said again as it was: refused, there is nothing of it to take up. */
  again?: true;
  /** The message as the composer sent it: an edit the server refused is taken up from it. */
  append?: AppendMessage;
  /** The last entry held when it first went out, "0" for none: a stored copy of it comes after. */
  after: string;
  /** The stored user entry, once the send was accepted. */
  userEntryId: string | null;
  /** The send was refused: the error it was refused with. */
  refusal?: unknown;
}

export interface ChatThreadInput {
  entries: readonly PublicTranscriptEntry[];
  live: readonly LiveTranscriptMessage[];
  pending: readonly PendingTurn[];
  /** The conversation's turn is running: its reply, the last one, is still being written. */
  running: boolean;
}

function isTurnEnd(entry: PublicTranscriptEntry): entry is StepEntry {
  return entry.kind === "step" && entry.type === "turn_end";
}

function isNotice(entry: PublicTranscriptEntry): boolean {
  return isTurnEnd(entry) && isNoticeTurn(parseTurnEnd(entry.data));
}

/** The last message `entries` hold, `null` when they hold none. */
export function headTurnOf(entries: readonly PublicTranscriptEntry[]): string | null {
  for (let at = entries.length - 1; at >= 0; at--) {
    const entry = entries[at]!;
    if (!isNotice(entry)) return entry.turn_id;
  }
  return null;
}

/** Whether the transcript holds what `turn` sent. */
export function isStored(turn: PendingTurn, entries: readonly PublicTranscriptEntry[]): boolean {
  return turn.userEntryId !== null && entries.some((entry) => entry.id === turn.userEntryId);
}

/** The transcript brought `turn`, a message on its way, before the answer to its send that says so. */
const cameFirst = (
  { after, userEntryId, parts }: PendingTurn,
  entries: readonly PublicTranscriptEntry[],
) =>
  userEntryId === null &&
  storedEntryOfTurn(
    entries.filter(({ id }) => Number(id) > Number(after)),
    parts,
    new Set(),
  ) !== null;

const questionIds = (entry: PublicTranscriptEntry): string[] =>
  entry.kind === "message" && entry.role === "assistant"
    ? entry.parts.flatMap((part) => (part.type === "tool_call" && part.question ? part.id : []))
    : [];

/** The question `entries`, of one message, end on: one refused or cut in it was never asked. */
function askedCall(
  entries: readonly PublicTranscriptEntry[],
): { callId: string; questions: AskedQuestion[] } | undefined {
  const ids = new Set(entries.flatMap(questionIds));
  if (ids.size === 0) return undefined;
  // Read again on every streamed piece: only what tells whether a question got its response.
  const about = entries.filter(
    (entry) =>
      entry.kind === "message" && entry.parts.some((part) => "id" in part && ids.has(part.id)),
  );
  let asked: ReturnType<typeof askedCall>;
  for (const item of transcriptItems(about, [], { running: false })) {
    if (item.kind !== "tool" || !item.question || neverAsked(item)) continue;
    asked = { callId: item.callId, questions: askedQuestions(item.arguments) };
  }
  return asked;
}

/** The message whose question the assistant waits on. */
const openQuestion = (messages: readonly ChatThreadMessage[]) =>
  messages.find(
    (message): message is AssistantThreadMessage =>
      message.role === "assistant" && message.question?.phase === "open",
  );

/** How many questions the card nobody has answered yet asks; `0` without one. */
export const questionsWaiting = (messages: readonly ChatThreadMessage[]): number =>
  askedCall(openQuestion(messages)?.entries ?? [])?.questions.length ?? 0;

/** The questions the agents launched by the calls of `entries` ask the person. */
function agentsAsking(entries: readonly PublicTranscriptEntry[]): QuestionState[] {
  return entries.flatMap((entry) => {
    if (entry.kind !== "message" || entry.role !== "tool") return [];
    return entry.parts.flatMap((part) => {
      const { question } = shownRunOf(part.response);
      if (!question) return [];
      return { runId: question.runId, phase: "open" as const };
    });
  });
}

/** The question of `message` that the run `runId` asked, the assistant's own or an agent's. */
export function questionIn(
  { question, agentQuestions = [] }: AssistantThreadMessage,
  runId: string,
): QuestionState | undefined {
  return question?.runId === runId
    ? question
    : agentQuestions.find((asked) => asked.runId === runId);
}

/** Puts `state` on the open question of the run `runId`, wherever `messages` show it. Whether one was open. */
function setOpen(
  messages: ChatThreadMessage[],
  runId: string,
  state: Partial<QuestionState>,
): boolean {
  let found = false;
  const set = (asked: QuestionState) => {
    if (asked.runId !== runId || asked.phase !== "open") return asked;
    found = true;
    return { ...asked, ...state };
  };
  for (const [at, message] of messages.entries()) {
    if (message.role !== "assistant" || !questionIn(message, runId)) continue;
    const { question, agentQuestions } = message;
    messages[at] = {
      ...message,
      ...(question ? { question: set(question) } : {}),
      ...(agentQuestions ? { agentQuestions: agentQuestions.map(set) } : {}),
    };
  }
  return found;
}

/** What `entry` answers to the question the call `callId` put; `undefined` when it is no answer to it. */
function outcomeIn(entry: PublicTranscriptEntry, callId: string): QuestionOutcome | undefined {
  if (entry.kind !== "message" || entry.role !== "tool") return undefined;
  const part = entry.parts.find(({ id }) => id === callId);
  return part && questionOutcome(part.response);
}

/** The answer `parts`, of a message of the person, give to a question; `undefined` for a plain message. */
export const answerIn = (parts: readonly UserPart[]): AgentAnswerPart | undefined =>
  parts.find((part) => part.type === "agent_answer");

/** By the entry that answers the assistant: the same parts each time, for its message to be the same. */
const partsOfAnswer = new WeakMap<PublicTranscriptEntry, readonly UserPart[]>();

function sameQuestion(a: QuestionState | undefined, b: QuestionState | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.runId === b.runId && a.phase === b.phase && a.reply === b.reply && a.refused === b.refused
  );
}

function sameMessage(a: ChatThreadMessage, b: ChatThreadMessage): boolean {
  if (a.id !== b.id || a.turnId !== b.turnId || a.refused !== b.refused) return false;
  if (a.role === "user" || b.role === "user") {
    return a.role === "user" && b.role === "user" && a.parts === b.parts;
  }
  const { agentQuestions = [] } = a;
  return (
    sameQuestion(a.question, b.question) &&
    agentQuestions.length === (b.agentQuestions?.length ?? 0) &&
    agentQuestions.every((asked, i) => sameQuestion(asked, b.agentQuestions?.[i])) &&
    a.entries.length === b.entries.length &&
    a.entries.every((entry, i) => entry === b.entries[i]) &&
    a.live.length === b.live.length &&
    a.live.every((message, i) => message === b.live[i]) &&
    (a.end === null) === (b.end === null) &&
    a.running === b.running
  );
}

/** The stored entries as messages. `previous`: the last of them, which the next reply is named after. */
function storedMessages(entries: readonly PublicTranscriptEntry[]): {
  messages: ChatThreadMessage[];
  previous: string;
} {
  const messages: ChatThreadMessage[] = [];
  type Reply = Pick<AssistantThreadMessage, "id" | "end"> & {
    turnId: string;
    entries: PublicTranscriptEntry[];
  };
  let reply: Reply | null = null;
  // The last message that asked, until another one follows it.
  let asking: { runId: string; callId: string; questions: AskedQuestion[] } | undefined;
  let previous = "start";
  const closeReply = () => {
    if (!reply) return;
    const asked = askedCall(reply.entries);
    const agentQuestions = agentsAsking(reply.entries);
    // Without an end, a run that is no message, which the conversation goes on from.
    const ended = reply.end?.finishReason ?? "stop";
    const asks = ended === "stop" || ended === "deadline";
    messages.push({
      ...reply,
      role: "assistant",
      live: [],
      running: false,
      ...(asked && {
        question: { runId: reply.turnId, phase: asks ? "open" : "closed" },
      }),
      ...(agentQuestions.length > 0 && { agentQuestions }),
    });
    // A notice posted since leaves the question open.
    if (!reply.end || !isNoticeTurn(reply.end)) {
      asking = asked && { runId: reply.turnId, ...asked };
    }
    reply = null;
  };
  const say = (entry: PublicTranscriptEntry, parts: readonly UserPart[]) => {
    const given = answerIn(parts);
    if (given) setOpen(messages, given.runId, { phase: "answered", reply: given.reply });
    messages.push({ id: entry.id, role: "user", turnId: entry.turn_id, parts });
    previous = entry.id;
  };
  for (const entry of entries) {
    if (reply && reply.turnId !== entry.turn_id) closeReply();
    if (asking && entry.turn_id !== asking.runId && !isNotice(entry)) {
      const { runId, callId, questions } = asking;
      const outcome = outcomeIn(entry, callId);
      asking = undefined;
      if (outcome && !("in_message" in outcome)) {
        const parts = partsOfAnswer.get(entry) ?? [
          { type: "agent_answer", runId, agent: "", questions, reply: outcome },
        ];
        partsOfAnswer.set(entry, parts);
        say(entry, parts);
        continue;
      }
      // Anything else than an answer followed it: nobody can answer it any more.
      setOpen(messages, runId, { phase: outcome ? "answered" : "closed" });
      // Answered by a plain message: its own entry follows.
      if (outcome) continue;
    }
    if (entry.kind === "message" && entry.role === "user") {
      closeReply();
      say(entry, entry.parts);
    } else {
      reply ??= { id: `reply:${previous}`, turnId: entry.turn_id, entries: [], end: null };
      reply.entries.push(entry);
      if (isTurnEnd(entry)) {
        reply.end = parseTurnEnd(entry.data);
        closeReply();
      }
      previous = entry.id;
    }
  }
  closeReply();
  return { messages, previous };
}

/** What a question became, for its answer to be refused so: it takes none any more. */
const SETTLED: Partial<Record<string, "closed" | "elsewhere">> = {
  chat_question_closed: "closed",
  run_not_awaiting_answer: "closed",
  run_already_answered: "elsewhere",
};
export const settledBy = (refusal: unknown) => SETTLED[refusalCode(refusal) ?? ""];

/** `messages` with `turn`, an answer or a new version the server refused, where it was sent from. */
function withRefused(messages: ChatThreadMessage[], turn: PendingTurn): void {
  const { replaces, parts, refusal } = turn;
  if (replaces) {
    const at = messages.findIndex((said) => said.role === "user" && said.turnId === replaces);
    const said = messages[at];
    if (said?.role === "user") messages[at] = { ...said, refused: turn };
    return;
  }
  const given = answerIn(parts);
  const phase = settledBy(refusal);
  if (given) setOpen(messages, given.runId, phase ? { phase } : { refused: turn });
}

function groupEntries(input: ChatThreadInput): ChatThreadMessage[] {
  const pending = input.pending.filter((turn) => !isStored(turn, input.entries));
  const cutBy = pending.find(
    ({ replaces, refusal }) => replaces && refusal === undefined,
  )?.replaces;
  const cut = input.entries.findIndex((entry) => entry.turn_id === cutBy);
  const entries = cut === -1 ? input.entries : input.entries.slice(0, cut);
  const { messages, previous } = storedMessages(entries);

  for (const turn of pending) {
    const refused = turn.refusal !== undefined;
    if (refused && (answerIn(turn.parts) || turn.replaces)) {
      withRefused(messages, turn);
      continue;
    }
    // The path already moved: the transcript brings what this one sent.
    if (turn.replaces && cut === -1) continue;
    if (!refused && cameFirst(turn, entries)) continue;
    // What is sent answers: a card's question, or a plain message the one the assistant waits on.
    const given = answerIn(turn.parts);
    const answers = given?.runId ?? (refused ? undefined : openQuestion(messages)?.turnId);
    const open = answers && setOpen(messages, answers, { phase: "answered", reply: given?.reply });
    // The transcript brought the answer first: this one, or that of another tab.
    if (given && !open) continue;
    messages.push({ id: turn.localId, role: "user", turnId: null, parts: turn.parts });
    if (refused) {
      messages.push({
        id: `reply:${turn.localId}`,
        role: "assistant",
        turnId: null,
        entries: [],
        live: [],
        end: null,
        running: false,
        refused: turn,
      });
    }
  }

  const last = messages[messages.length - 1];
  const lastEntry = entries[entries.length - 1];
  const open =
    last?.role === "assistant" &&
    last.end === null &&
    !last.refused &&
    last.turnId === lastEntry?.turn_id;
  if (input.running || input.live.length > 0) {
    if (open) {
      messages[messages.length - 1] = {
        ...last,
        live: input.live,
        running: true,
        ...(last.question ? { question: { ...last.question, phase: "waiting" } } : {}),
        ...(last.agentQuestions
          ? { agentQuestions: last.agentQuestions.map((asked) => ({ ...asked, phase: "waiting" })) }
          : {}),
      };
    } else if (last?.role !== "assistant" || !last.refused) {
      // The reply has nothing stored yet: drawn empty, under the id its first entry keeps.
      const after = last?.role === "user" ? last.id : previous;
      messages.push({
        id: `reply:${after}`,
        role: "assistant",
        turnId: null,
        entries: [],
        live: input.live,
        end: null,
        running: true,
      });
    }
  }
  return messages;
}

/**
 * The thread's messages over successive inputs. A message equal to the one built before is
 * returned as that same object: assistant-ui converts each message once per identity, and a
 * reply that settled long ago must not be converted again on every streamed piece.
 */
export function createChatThread(): (input: ChatThreadInput) => readonly ChatThreadMessage[] {
  let previous = new Map<string, ChatThreadMessage>();
  return (input) => {
    const built = groupEntries(input);
    const next = new Map<string, ChatThreadMessage>();
    const messages = built.map((message) => {
      const held = previous.get(message.id);
      const kept = held && sameMessage(held, message) ? held : message;
      next.set(kept.id, kept);
      return kept;
    });
    previous = next;
    return messages;
  };
}

/**
 * The thread message behind an assistant-ui message (`getExternalStoreMessages`), or `message`
 * itself when it already is one; `null` for anything else.
 */
export function chatSourceOf(message: unknown): ChatThreadMessage | null {
  const record = asRecordOrNull(message);
  if (!record) return null;
  // An assistant-ui message has `parts` of its own: its store message first.
  const [source] = getExternalStoreMessages<ChatThreadMessage>(message as never);
  if (source) return source;
  return "entries" in record || "parts" in record ? (record as unknown as ChatThreadMessage) : null;
}

/** How the turn behind `message` ended; `null` while it runs, or for a user message. */
export function turnEndOf(message: unknown): ChatTurnEnd | null {
  const source = chatSourceOf(message);
  return source?.role === "assistant" ? source.end : null;
}

const OPENED_BY_PLATFORM: ReadonlySet<unknown> = new Set([
  RUNS_ENDED_REASON,
  PROPOSAL_ANSWERED_REASON,
]);

/**
 * The step opening the reply behind `message` when no user message above it did: ended runs or the
 * answer to a proposed change of settings started it (`chat-messages/wake.ts` of the API).
 */
export function resumedBy(message: unknown): StepEntry | undefined {
  const source = chatSourceOf(message);
  if (source?.role !== "assistant") return undefined;
  return source.entries.find(
    (entry): entry is StepEntry =>
      entry.kind === "step" &&
      entry.type === "reprompt" &&
      OPENED_BY_PLATFORM.has(asRecordOrNull(entry.data)?.reason),
  );
}

// ─── assistant-ui messages ──────────────────────────────────────────────────

type LikePart = Exclude<ThreadMessageLike["content"], string>[number];
type LikeAttachment = NonNullable<ThreadMessageLike["attachments"]>[number];

/** The turn's own failure is the message's error (`MessageError`), never a step of its reply. */
function leftOut(entry: PublicTranscriptEntry, end: ChatTurnEnd | null): boolean {
  return entry.kind === "step" && entry.type === "error" && turnFailed(end);
}

const itemsOfReply = new WeakMap<AssistantThreadMessage, readonly TranscriptItem[]>();

/**
 * What the reply holds, in order: the shared renderer's items over its entries and what the model
 * is writing. Built once per message: the thread keeps a settled reply's identity.
 */
export function replyItems(message: AssistantThreadMessage): readonly TranscriptItem[] {
  let items = itemsOfReply.get(message);
  if (!items) {
    const entries = message.entries.filter((entry) => !leftOut(entry, message.end));
    items = transcriptItems(entries, message.live, { running: message.running });
    itemsOfReply.set(message, items);
  }
  return items;
}

/** What the item gives to read: the model's text, or an agent's answer shown as it is. */
function itemText(item: TranscriptItem): string | null {
  if (item.kind === "tool") return shownRunOf(item.response?.response).answer;
  if (item.kind !== "message") return null;
  const text = item.parts.map((part) => (part.type === "text" ? part.content : "")).join("");
  return text.trim() ? text : null;
}

/**
 * One assistant-ui part per item: a text's for a text (what renders it and what copy reads), a
 * placeholder for the rest, and for a blank text, which assistant-ui would drop and so shift
 * every index after it.
 */
function itemPart(item: TranscriptItem): LikePart {
  const text = itemText(item);
  return text === null ? { type: "data-item", data: { id: item.id } } : { type: "text", text };
}

/** Whether agents alone speak in the reply behind `message`: the model wrote no text beside what they say or ask. */
export function agentsAloneAnswer(message: unknown): boolean {
  const source = chatSourceOf(message);
  if (source?.role !== "assistant") return false;
  const said = replyItems(source).filter(
    (item) =>
      itemText(item) !== null ||
      (item.kind === "tool" && shownRunOf(item.response?.response).question !== null),
  );
  return said.length > 0 && said.every((item) => item.kind === "tool");
}

function assistantContent(message: AssistantThreadMessage): LikePart[] {
  return replyItems(message).map(itemPart);
}

function assistantStatus(message: AssistantThreadMessage): ThreadMessageLike["status"] {
  if (message.refused) {
    return { type: "incomplete", reason: "error", error: message.refused.refusal as never };
  }
  if (message.running) return { type: "running" };
  if (message.end?.finishReason === "cancelled") return { type: "incomplete", reason: "cancelled" };
  if (turnFailed(message.end)) return { type: "incomplete", reason: "error" };
  return { type: "complete", reason: "stop" };
}

function attachmentOf(part: Extract<UserPart, { type: "file" }>, id: string): LikeAttachment {
  // The file's space rides on its content part, which assistant-ui keeps whole (`run-events.ts`).
  const content = {
    type: "file" as const,
    data: part.uri,
    mimeType: part.mime_type,
    ...(part.name ? { filename: part.name } : {}),
    ...(part.spaceId ? { spaceId: part.spaceId } : {}),
  };
  return {
    id,
    type: part.mime_type.startsWith("image/") ? "image" : "file",
    name: part.name ?? part.uri,
    contentType: part.mime_type,
    status: { type: "complete" },
    content: [content],
  };
}

function userMessage(message: UserThreadMessage): ThreadMessageLike {
  const content: LikePart[] = [];
  const attachments: LikeAttachment[] = [];
  for (const [index, part] of message.parts.entries()) {
    switch (part.type) {
      case "text":
        content.push({ type: "text", text: part.content });
        break;
      case "agent_launch":
        content.push({
          type: AGENT_PROMPT_PART_TYPE,
          data: { name: part.name, title: part.title },
        });
        break;
      case "file":
        attachments.push(attachmentOf(part, `${message.id}:${index}`));
        break;
      // The resume a connect card sent is read off the source message (`resume-metadata.ts`).
      case "integration_resumed":
        break;
      // What copy reads: the bubble draws the answer under its questions (`thread.tsx`).
      case "agent_answer":
        if (!("skipped" in part.reply)) content.push({ type: "text", text: agentAnswerText(part) });
        break;
    }
  }
  return {
    id: message.id,
    role: "user",
    content,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

/** The external store's `convertMessage`. */
export function convertChatMessage(message: ChatThreadMessage): ThreadMessageLike {
  if (message.role === "user") return userMessage(message);
  return {
    id: message.id,
    role: "assistant",
    content: assistantContent(message),
    status: assistantStatus(message),
  };
}
