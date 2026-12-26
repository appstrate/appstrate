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
 * A question the assistant asks is a card of the message that asked ({@link QuestionState}): the
 * entry that answers it opens the next message and is drawn on that card, never in the reply. So is
 * the question of an agent it launched, when it is the person's: its answer is a message of theirs.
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
  RUNS_ENDED_REASON,
  runLaunchedStepDataSchema,
  type PublicTranscriptEntry,
} from "@appstrate/core/transcript";
import { AGENT_PROMPT_PART_TYPE } from "@appstrate/core/chat-message";
import type { LiveTranscriptMessage } from "@appstrate/ui/transcript/state";
import {
  agentAnswerText,
  opensOnAnswer,
  transcriptItems,
  type StepEntry,
  type TranscriptItem,
  type UserPart,
} from "@appstrate/ui/transcript/rows";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { askedQuestions, questionOutcome, type QuestionOutcome } from "@appstrate/core/question";
import { refusalCode } from "@appstrate/shared-types/chat/turn-error";
import { shownAnswerOf, shownQuestionOf } from "./run-events.ts";
import { parseTurnEnd, turnFailed, type ChatTurnEnd } from "./turn-end.ts";

/** How far a question to the person is: the assistant's, or one of an agent it launched. */
export interface QuestionState {
  /** The call that asked, or that launched the agent. */
  callId: string;
  /** An agent's: its run that asks, and those the conversation launched since, one of which may answer it. */
  run?: { id: string; since: readonly string[] };
  /** How many questions its card asks. */
  count: number;
  /**
   * `waiting`: the message that asked still runs; `sending`: the answer is on its way; `closed`: nobody
   * can answer any more, that message was stopped or failed, or another followed it. The transcript
   * does not say that a run was abandoned, or answered elsewhere: an agent's is read apart
   * (`useAwaited`), one the conversation replies to is told by the refusal of its answer.
   */
  phase: "waiting" | "open" | "sending" | "answered" | "closed";
  outcome?: QuestionOutcome;
  /** The message the answer opened, when it was given on the card. */
  answeredBy?: string;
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
  /** What it answers was given on an agent's card: no user message above it. */
  repliesToCard?: true;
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
  /** What the person wrote; nothing for an answer given on a card. */
  parts: readonly UserPart[];
  /** The message this is another version of: it and all that follows it leave the thread. */
  replaces?: string;
  /** The question answered on its card. */
  answer?: { turnId: string; callId: string; outcome: QuestionOutcome };
  /** The message as the composer sent it: an edit the server refused is taken up from it. */
  append?: AppendMessage;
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

/** A run's notice: posted after a message, it is none itself. */
function isNotice(entry: PublicTranscriptEntry): boolean {
  return isTurnEnd(entry) && parseTurnEnd(entry.data).runNotice !== undefined;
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

/** The question `entries`, of one message, end on: one refused in the same message was never asked. */
function askedCall(
  entries: readonly PublicTranscriptEntry[],
): Pick<QuestionState, "callId" | "count"> | undefined {
  let asked: ReturnType<typeof askedCall>;
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.role === "user") continue;
    for (const part of entry.parts) {
      if (part.type === "tool_call" && part.question)
        asked = { callId: part.id, count: askedQuestions(part.arguments).length };
      if (part.type === "tool_call_response" && part.id === asked?.callId) asked = undefined;
    }
  }
  return asked;
}

/** How many questions the card nobody has answered yet asks; `0` without one. */
export function questionsWaiting(messages: readonly ChatThreadMessage[]): number {
  for (const message of messages) {
    if (message.role === "assistant" && message.question?.phase === "open")
      return message.question.count;
  }
  return 0;
}

/** The questions the agents launched by the calls of `entries` ask the person. */
function agentsAsking(
  entries: readonly PublicTranscriptEntry[],
  launched: readonly { entryId: string; runId: string }[],
): QuestionState[] {
  return entries.flatMap((entry) => {
    if (entry.kind !== "message" || entry.role !== "tool") return [];
    return entry.parts.flatMap((part) => {
      const shown = shownQuestionOf(part.response);
      if (!shown) return [];
      const since = launched.filter(({ entryId }) => Number(entryId) > Number(entry.id));
      return {
        callId: part.id,
        run: { id: shown.runId, since: since.map(({ runId }) => runId) },
        count: shown.questions.length,
        phase: "open" as const,
      };
    });
  });
}

/** The question of `message` that the call `callId` put, the assistant's own or an agent's. */
export function questionIn(
  { question, agentQuestions = [] }: AssistantThreadMessage,
  callId: string,
): QuestionState | undefined {
  return question?.callId === callId
    ? question
    : agentQuestions.find((asked) => asked.callId === callId);
}

/** The question the message `turnId` of the person answers on its card, and the message that asks it. */
export function questionAnsweredBy(
  messages: readonly ChatThreadMessage[],
  turnId: string,
): { asking: AssistantThreadMessage; question: QuestionState } | undefined {
  for (const asking of messages) {
    if (asking.role !== "assistant") continue;
    const question = [asking.question, ...(asking.agentQuestions ?? [])].find(
      (asked) => asked?.answeredBy === turnId,
    );
    if (question) return { asking, question };
  }
  return undefined;
}

/** `message` with `state` on its question `callId`. */
function withQuestion(
  message: AssistantThreadMessage,
  callId: string,
  state: Partial<QuestionState>,
): AssistantThreadMessage {
  const { question, agentQuestions } = message;
  const set = (asked: QuestionState) => (asked.callId === callId ? { ...asked, ...state } : asked);
  return {
    ...message,
    ...(question ? { question: set(question) } : {}),
    ...(agentQuestions ? { agentQuestions: agentQuestions.map(set) } : {}),
  };
}

/** What `entry` answers to the question `asking` ends on; `undefined` when it is no answer to it. */
function answerIn(
  entry: PublicTranscriptEntry,
  asking: AssistantThreadMessage | undefined,
): QuestionOutcome | undefined {
  if (!asking?.question || entry.turn_id === asking.turnId) return undefined;
  if (entry.kind !== "message" || entry.role !== "tool") return undefined;
  const part = entry.parts.find(({ id }) => id === asking.question?.callId);
  return part && questionOutcome(part.response);
}

function sameQuestion(a: QuestionState | undefined, b: QuestionState | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.callId === b.callId &&
    a.phase === b.phase &&
    a.answeredBy === b.answeredBy &&
    a.refused === b.refused &&
    a.run?.since.length === b.run?.since.length &&
    JSON.stringify(a.outcome) === JSON.stringify(b.outcome)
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

/** The stored entries as messages, each question's answer on the message that asked. */
function storedMessages(entries: readonly PublicTranscriptEntry[]): ChatThreadMessage[] {
  const messages: ChatThreadMessage[] = [];
  type Reply = Pick<AssistantThreadMessage, "id" | "turnId" | "end" | "repliesToCard"> & {
    entries: PublicTranscriptEntry[];
  };
  let reply: Reply | null = null;
  // The last message that asked, until another one follows it.
  let asking: AssistantThreadMessage | undefined;
  let previous = "start";
  let onCard = false;
  const launched = entries.flatMap((entry) => {
    if (entry.kind !== "step" || entry.type !== "run_launched") return [];
    const { data } = runLaunchedStepDataSchema.safeParse(entry.data);
    return data ? [{ entryId: entry.id, runId: data.runId }] : [];
  });
  const closeReply = () => {
    if (!reply) return;
    const asked = askedCall(reply.entries);
    const agentQuestions = agentsAsking(reply.entries, launched);
    // Without an end, a run that is no message, which the conversation goes on from.
    const ended = reply.end?.finishReason ?? "stop";
    const asks = ended === "stop" || ended === "deadline";
    const message: AssistantThreadMessage = {
      ...reply,
      role: "assistant",
      live: [],
      running: false,
      ...(asked && { question: { ...asked, phase: asks ? "open" : "closed" } }),
      ...(agentQuestions.length > 0 && { agentQuestions }),
    };
    messages.push(message);
    // A notice posted since leaves the question open.
    if (!reply.end?.runNotice) asking = message.question ? message : undefined;
    reply = null;
  };
  const settle = (state: Partial<QuestionState>) => {
    if (!asking?.question) return;
    messages[messages.indexOf(asking)] = withQuestion(asking, asking.question.callId, state);
    asking = undefined;
  };
  /** Whether what the message `turnId` replies to an agent is drawn on that agent's card. */
  const settleAgent = (parts: readonly UserPart[], turnId: string): boolean => {
    const given = parts.find((part) => part.type === "agent_answer");
    if (!given) return false;
    for (const [at, message] of messages.entries()) {
      if (message.role !== "assistant") continue;
      const asked = message.agentQuestions?.find(({ run }) => run?.id === given.runId);
      if (!asked) continue;
      const answered = { phase: "answered", outcome: given.reply, answeredBy: turnId } as const;
      messages[at] = withQuestion(message, asked.callId, answered);
      return parts.length === 1;
    }
    return false;
  };
  for (const entry of entries) {
    if (reply && reply.turnId !== entry.turn_id) closeReply();
    const answer = answerIn(entry, asking);
    if (answer) {
      const onCard = !("in_message" in answer);
      settle({
        phase: "answered",
        outcome: answer,
        ...(onCard ? { answeredBy: entry.turn_id } : {}),
      });
      continue;
    }
    // Anything else than an answer followed it: nobody can answer it any more.
    if (entry.turn_id !== asking?.turnId && !isNotice(entry)) settle({ phase: "closed" });
    if (entry.kind === "message" && entry.role === "user") {
      closeReply();
      onCard = settleAgent(entry.parts, entry.turn_id);
      if (!onCard)
        messages.push({ id: entry.id, role: "user", turnId: entry.turn_id, parts: entry.parts });
    } else {
      reply ??= {
        id: `reply:${previous}`,
        turnId: entry.turn_id,
        entries: [],
        end: null,
        ...(onCard && { repliesToCard: true }),
      };
      onCard = false;
      reply.entries.push(entry);
      if (isTurnEnd(entry)) {
        reply.end = parseTurnEnd(entry.data);
        closeReply();
      }
    }
    previous = entry.id;
  }
  closeReply();
  return messages;
}

/** What a card becomes of an answer refused with one of these: it takes none any more. */
const REFUSED_PHASE: Partial<Record<string, QuestionState["phase"]>> = {
  chat_question_closed: "closed",
  run_not_awaiting_answer: "closed",
  run_already_answered: "answered",
};

/** `messages` with the state `turn`, an answer or a new version the server refused, gives one of them. */
function withRefused(messages: ChatThreadMessage[], turn: PendingTurn): void {
  const { answer, replaces } = turn;
  const at = messages.findIndex((message) =>
    answer
      ? message.role === "assistant" &&
        message.turnId === answer.turnId &&
        questionIn(message, answer.callId) !== undefined
      : message.role === "user" && message.turnId === replaces,
  );
  const message = messages[at];
  if (message?.role === "user") messages[at] = { ...message, refused: turn };
  if (message?.role !== "assistant" || !answer) return;
  // Answered in another tab meanwhile: what was refused here is no answer to that.
  if (questionIn(message, answer.callId)?.answeredBy !== replaces) return;
  const phase = REFUSED_PHASE[refusalCode(turn.refusal) ?? ""];
  messages[at] = withQuestion(message, answer.callId, phase ? { phase } : { refused: turn });
}

function groupEntries(input: ChatThreadInput): ChatThreadMessage[] {
  const pending = input.pending.filter((turn) => !isStored(turn, input.entries));
  const cutBy = pending.find(
    ({ replaces, refusal }) => replaces && refusal === undefined,
  )?.replaces;
  const cut = input.entries.findIndex((entry) => entry.turn_id === cutBy);
  const entries = cut === -1 ? input.entries : input.entries.slice(0, cut);
  const messages = storedMessages(entries);

  for (const turn of pending) {
    const refused = turn.refusal !== undefined;
    if (refused && (turn.answer || turn.replaces)) {
      withRefused(messages, turn);
      continue;
    }
    // The path already moved: the transcript brings what this one sent.
    if (turn.replaces && cut === -1) continue;
    const { answer } = turn;
    /** What is sent answers: a card's question, or a plain message the one the assistant waits on. */
    const answeredIn = (message: AssistantThreadMessage) => {
      const asked = answer ? questionIn(message, answer.callId) : message.question;
      return asked?.phase === "open" ? asked.callId : undefined;
    };
    for (const [at, message] of refused ? [] : messages.entries()) {
      if (message.role !== "assistant") continue;
      const callId = answeredIn(message);
      if (callId === undefined) continue;
      const state = answer
        ? ({ phase: "sending", outcome: answer.outcome } as const)
        : ({ phase: "answered", outcome: { in_message: true } } as const);
      messages[at] = withQuestion(message, callId, state);
      break;
    }
    if (turn.answer) continue;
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
  // Not a run the conversation goes on from, which has no end either: its answer follows it.
  const open =
    last?.role === "assistant" &&
    last.end === null &&
    !last.refused &&
    last.turnId === lastEntry?.turn_id &&
    last.question?.phase !== "sending";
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
      const after = last?.role === "user" ? last.id : (lastEntry?.id ?? "start");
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

/**
 * Whether the reply behind `message` answers no user message above it: ended runs started it
 * (`chat-messages/wake.ts` of the API), or an answer given on a question's card.
 */
export function startedUnwritten(message: unknown): boolean {
  const source = chatSourceOf(message);
  if (source?.role !== "assistant") return false;
  return (
    source.repliesToCard === true ||
    source.entries.some(
      (entry) =>
        entry.kind === "step" &&
        (opensOnAnswer(entry) ||
          (entry.type === "reprompt" && asRecordOrNull(entry.data)?.reason === RUNS_ENDED_REASON)),
    )
  );
}

// ─── assistant-ui messages ──────────────────────────────────────────────────

type LikePart = Exclude<ThreadMessageLike["content"], string>[number];
type LikeAttachment = NonNullable<ThreadMessageLike["attachments"]>[number];

/**
 * The steps a reply does not draw: the turn's own failure, which is the message's error
 * (`MessageError`), and a warning of level info, which says of the run replied to what somebody
 * chose for it: its page tells it.
 */
function leftOut(entry: PublicTranscriptEntry, end: ChatTurnEnd | null): boolean {
  if (entry.kind !== "step") return false;
  return (
    (entry.type === "error" && turnFailed(end)) ||
    (entry.type === "warning" && entry.level === "info")
  );
}

const itemsOfReply = new WeakMap<AssistantThreadMessage, readonly TranscriptItem[]>();

/**
 * What the reply draws, in order: the shared renderer's items over its entries and what the model
 * is writing. Built once per message: the thread keeps a settled reply's identity.
 */
export function replyItems(message: AssistantThreadMessage): readonly TranscriptItem[] {
  let items = itemsOfReply.get(message);
  if (!items) {
    const entries = message.entries.filter((entry) => !leftOut(entry, message.end));
    items = transcriptItems(entries, message.live, { running: message.running }).filter(
      // A question refused in its own message was never asked.
      (item) => item.kind !== "tool" || !item.question || !item.response,
    );
    itemsOfReply.set(message, items);
  }
  return items;
}

/** What the item gives to read: the model's text, or an agent's answer shown as it is. */
function itemText(item: TranscriptItem): string | null {
  if (item.kind === "tool") return shownAnswerOf(item.response?.response);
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
      (item.kind === "tool" && shownQuestionOf(item.response?.response) !== null),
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
      // Drawn on the agent's card; in the message itself when the thread shows no such card.
      case "agent_answer":
        if (message.parts.length === 1 && !("skipped" in part.reply))
          content.push({ type: "text", text: agentAnswerText(part) });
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

/** How many questions of an agent `message` passes, saying nothing else; `0` for any other. */
export function questionsPassed(message: ChatThreadMessage | null): number {
  if (message?.role !== "user" || message.parts.length !== 1) return 0;
  const [part] = message.parts;
  return part?.type === "agent_answer" && "skipped" in part.reply ? part.questions.length : 0;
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
