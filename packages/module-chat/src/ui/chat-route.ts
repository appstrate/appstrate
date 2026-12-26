// SPDX-License-Identifier: Apache-2.0

/**
 * Where every chat call goes, and which space it names. One kind of conversation: it belongs to the
 * organization, so there is one route base. Calls that are not the chat's own (integrations,
 * uploads, run reads) keep the host's working-space headers.
 */

import type { AppendMessage } from "@assistant-ui/react";
import { realtimeTranscriptUrl } from "@appstrate/core/realtime-url";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { appstrateResumeSchema } from "@appstrate/core/chat-turn-metadata";
import { AGENT_ANSWER_PART_TYPE, AGENT_PROMPT_PART_TYPE } from "@appstrate/core/chat-message";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import {
  PATH_CHANGED,
  TRANSCRIPT_PAGE,
  type TranscriptSource,
} from "@appstrate/ui/transcript/use-transcript";
import type {
  AgentQuestionReply,
  ChatQuestionReply,
  QuestionOutcome,
} from "@appstrate/core/question";
import { refusalCode } from "@appstrate/shared-types/chat/turn-error";
import type { ChatSkillSelection } from "@appstrate/shared-types/chat/skills";
import type { ChatTurnAccepted } from "@appstrate/shared-types/chat/attachments";
import type { ModelChoiceChange } from "./model-choice.ts";
import {
  actsIn,
  errorStatus,
  jsonInit,
  type ChatRequest,
  type ChatTransport,
} from "./runtime-context.ts";
import { sendWithDirectives } from "./directive-send.ts";
import { resumedPartOf } from "./resume-metadata.ts";
import type { UserPart } from "@appstrate/ui/transcript/rows";

/** The chat route `suffix` (`/sessions`, `` for the turn) of the transport's organization. */
export function chatPath(transport: Pick<ChatTransport, "orgId">, suffix = ""): string {
  return `/api/orgs/${transport.orgId}/chat${suffix}`;
}

/**
 * The space a new conversation takes as its origin: the one the host is looking at, when the chat
 * acts there (the server refuses a space outside the acting set). `undefined` in « Tous les espaces »
 * and in a space the chat cannot act in: the conversation then has no origin space.
 */
export function selectedOriginSpaceId(
  transport: Pick<ChatTransport, "spaceId"> | null | undefined,
  actingSpaceIds: readonly string[] | null,
): string | undefined {
  const spaceId = transport?.spaceId;
  return spaceId && actsIn(actingSpaceIds, spaceId) ? spaceId : undefined;
}

/** What a turn that creates the conversation carries: its origin space and its limit. */
export interface ConversationCreation {
  spaceId?: string;
  restricted?: true;
}

/** What a send says, beside the settings of its turn. */
export interface TurnContent {
  message?: SubmittedMessage | AgentReplyMessage;
  /** In place of a message: the answer to a question of the assistant, given on its card. */
  answer?: ChatQuestionReply;
  /** The message this is another version of; with nothing else, the same thing again. */
  replaces_turn_id?: string;
}

/** The new user message as `POST /chat` takes it (`submittedChatMessageSchema`). */
interface SubmittedMessage {
  id: string;
  role: "user";
  parts: (
    | { type: "text"; text: string }
    | { type: "file"; url: string; mediaType: string; filename?: string }
    | { type: typeof AGENT_PROMPT_PART_TYPE; data: { name: string; title: string } }
  )[];
  metadata?: { appstrate: { resume: unknown } };
}

/** The person's reply on the card of an agent the conversation launched: a message of theirs. */
interface AgentReplyMessage {
  id: string;
  role: "user";
  parts: [{ type: typeof AGENT_ANSWER_PART_TYPE; data: AgentQuestionReply }];
}

export const agentReplyMessage = (id: string, data: AgentQuestionReply): AgentReplyMessage => ({
  id,
  role: "user",
  parts: [{ type: AGENT_ANSWER_PART_TYPE, data }],
});

/** A message the composer (or a connect card, a retry) appends: what is sent, and what is shown. */
export interface SubmittedTurn {
  message: SubmittedMessage;
  /** The message as its stored entry will hold it, shown until that entry arrives. */
  parts: UserPart[];
}

export function resumeOf(append: Pick<AppendMessage, "metadata">) {
  const custom = asRecordOrNull(append.metadata?.custom);
  return appstrateResumeSchema.safeParse(asRecordOrNull(custom?.appstrate)?.resume).data;
}

/**
 * The turn an appended message sends. Its text and its attachments, the agent a directive in the
 * text names (`sendWithDirectives`), and the resume a connect card's message carries.
 */
export function submittedTurnOf(append: AppendMessage, id: string): SubmittedTurn {
  const parts: SubmittedMessage["parts"] = [];
  for (const part of append.content) {
    if (part.type === "text") parts.push({ type: "text", text: part.text });
  }
  for (const attachment of append.attachments ?? []) {
    for (const part of attachment.content) {
      if (part.type === "file") {
        parts.push({
          type: "file",
          url: part.data,
          mediaType: part.mimeType,
          ...(part.filename ? { filename: part.filename } : {}),
        });
      }
    }
  }
  const resume = resumeOf(append);
  const message = sendWithDirectives<SubmittedMessage>({
    id,
    role: "user",
    parts,
    ...(resume ? { metadata: { appstrate: { resume } } } : {}),
  });
  const shown = message.parts.map((part): UserPart => {
    switch (part.type) {
      case "text":
        return { type: "text", content: part.text };
      case "file":
        return {
          type: "file",
          uri: part.url,
          mime_type: part.mediaType,
          ...(part.filename ? { name: part.filename } : {}),
        };
      default:
        return { type: "agent_launch", ...part.data, instructions: "" };
    }
  });
  return {
    message,
    parts: resume ? [...shown, resumedPartOf(resume)] : shown,
  };
}

/**
 * The body of a turn: what it says, the last message on screen, what it changes of the conversation's
 * model, the switches and, on the turn that creates the conversation, its origin space, limit and
 * skills (`creation`, `skills`; the server ignores them for an existing conversation, whose skills
 * change by PATCH).
 */
export function turnBody(args: {
  id: string;
  content: TurnContent;
  /** The last message the thread shows; `null` before the first one. */
  headTurnId: string | null;
  model: ModelChoiceChange;
  inlineRunsUseChatModel: boolean;
  /** Details every space of the turn in its context; sent only when on. */
  contextAllSpaces: boolean;
  skills: ChatSkillSelection | undefined;
  creation: ConversationCreation | undefined;
}) {
  const { id, content, headTurnId, model, inlineRunsUseChatModel, contextAllSpaces } = args;
  const { skills, creation } = args;
  return {
    id,
    ...content,
    ...(headTurnId ? { head_turn_id: headTurnId } : {}),
    ...(model.model_id ? { modelId: model.model_id } : {}),
    ...(model.generation ? { generation: model.generation } : {}),
    inline_runs_use_chat_model: inlineRunsUseChatModel,
    ...(contextAllSpaces && { context_all_spaces: true }),
    ...creation,
    ...(creation &&
      skills && {
        skill_discovery: skills.skillDiscovery,
        ...(skills.pinnedSkills.length > 0 && { pins: skills.pinnedSkills }),
      }),
  };
}

/** The question was answered already, in another tab or by the first of two clicks. */
interface AlreadyAnswered {
  turn_id: string;
  answered: QuestionOutcome;
}

/** Sends a turn; the server answers `202` once it stored what it says. A refusal throws. */
export async function sendTurn(
  transport: ChatTransport,
  body: ReturnType<typeof turnBody>,
): Promise<ChatTurnAccepted | AlreadyAnswered> {
  const res = await transport.request(chatPath(transport), jsonInit("POST", body));
  return (await res.json()) as ChatTurnAccepted | AlreadyAnswered;
}

/**
 * A transcript page through `request`: `null` when the server holds no such transcript (404, the
 * request having thrown it), the other failures thrown.
 */
export async function readTranscriptPage(
  request: ChatRequest,
  path: string,
): Promise<{ data: unknown[]; hasMore: boolean } | null> {
  let res: Response;
  try {
    res = await request(path);
  } catch (error) {
    if (errorStatus(error) === 404) return null;
    throw error;
  }
  const body = asRecordOrNull(await res.json());
  return { data: Array.isArray(body?.data) ? body.data : [], hasMore: body?.hasMore === true };
}

/** The pages read to find a send whose answer was lost: a bound on a transcript that keeps growing. */
const RECONCILE_PAGES = 5;

/**
 * The entries conversation `id` stores after entry `after` (from its start when `null`), read
 * page by page; empty when the server holds no such conversation.
 */
export async function readEntriesAfter(
  transport: ChatTransport,
  id: string,
  after: string | null,
): Promise<unknown[]> {
  const entries: unknown[] = [];
  let cursor = after;
  for (let read = 0; read < RECONCILE_PAGES; read++) {
    const query = new URLSearchParams({ limit: String(TRANSCRIPT_PAGE) });
    if (cursor) query.set("after", cursor);
    const page = await readTranscriptPage(
      transport.request,
      chatPath(transport, `/sessions/${id}/transcript?${query}`),
    );
    if (!page) break;
    entries.push(...page.data);
    const last = asRecordOrNull(page.data[page.data.length - 1])?.id;
    if (!page.hasMore || typeof last !== "string") break;
    cursor = last;
  }
  return entries;
}

/**
 * Where conversation `id`'s transcript is read: its stored pages, then its live stream, which the
 * session cookie alone authorizes (the role preview rides in the query, as on every stream).
 */
export function conversationTranscriptSource(
  transport: ChatTransport,
  id: string,
): TranscriptSource {
  return {
    ...(transport.onStreamRejected ? { onStreamRejected: transport.onStreamRejected } : {}),
    key: `${transport.orgId}:${id}:${transport.getHeaders()[VIEW_AS_HEADER] ?? ""}`,
    async loadPage(after) {
      const query = new URLSearchParams({ limit: String(TRANSCRIPT_PAGE) });
      if (after) query.set("after", after);
      try {
        return await readTranscriptPage(
          transport.request,
          chatPath(transport, `/sessions/${id}/transcript?${query}`),
        );
      } catch (error) {
        if (after !== null && refusalCode(error) === "chat_head_moved") return PATH_CHANGED;
        throw error;
      }
    },
    streamUrl: (after) =>
      realtimeTranscriptUrl({
        chatSessionId: id,
        orgId: transport.orgId,
        after,
        viewAs: transport.getHeaders()[VIEW_AS_HEADER] ?? null,
      }),
  };
}
