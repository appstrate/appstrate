// SPDX-License-Identifier: Apache-2.0

/**
 * Where every chat call goes, and which space it names. One kind of conversation: it belongs to the
 * organization, so there is one route base. Calls that are not the chat's own (integrations,
 * uploads, run reads) keep the host's working-space headers.
 */

import { DefaultChatTransport, type UIMessage, type UIMessageChunk } from "ai";
import type { ChatSkillSelection } from "../skills.ts";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { actsIn, type ChatTransport } from "./runtime-context.ts";
import type { StreamObserver } from "./stream-recovery.ts";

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

/**
 * The body of a turn: the messages, the generation settings, the composer switches and, on the
 * turn that creates the conversation, its origin space, limit and skills (`creation`, `skills`;
 * the server ignores them for an existing conversation, whose skills change by PATCH).
 */
export function turnBody(args: {
  body: object | undefined;
  id: string;
  messages: UIMessage[];
  generation: ModelGenerationSettings;
  inlineRunsUseChatModel: boolean;
  /** Details every space of the turn in its context; sent only when on. */
  contextAllSpaces: boolean;
  skills: ChatSkillSelection | undefined;
  creation: ConversationCreation | undefined;
}) {
  const {
    body,
    id,
    messages,
    generation,
    inlineRunsUseChatModel,
    contextAllSpaces,
    skills,
    creation,
  } = args;
  return {
    ...body,
    id,
    messages,
    generation,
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

/**
 * The transport of a conversation's turns. `useChat` keeps the first transport it sees for an id,
 * so everything it sends is read at request time: the route (a conversation can mount before the
 * host's transport is ready), the headers and the body. Resume targets the per-session stream
 * endpoint (the chat id is the conversation id).
 *
 * `observer` is told what the server answered and whether the stream it handed over carried the
 * turn's end, which the SDK's own callbacks do not tell apart (`stream-recovery.ts`).
 */
export function createTurnTransport(read: {
  getTransport: () => ChatTransport | undefined;
  headers: () => Record<string, string>;
  body: (request: { id: string; messages: UIMessage[]; body: object | undefined }) => object;
  observer?: StreamObserver;
}): DefaultChatTransport<UIMessage> {
  // A turn needs the organization's route: without the host's transport there is nowhere to send it.
  const transport = (): ChatTransport => {
    const current = read.getTransport();
    if (!current) throw new Error("module-chat: a turn was sent before the host's transport");
    return current;
  };
  // The server ends every turn with a `finish` chunk, after an `error` chunk when it failed.
  const observed = (stream: ReadableStream<UIMessageChunk>): ReadableStream<UIMessageChunk> =>
    stream.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          if (chunk.type === "finish" || chunk.type === "error") read.observer?.settled();
          controller.enqueue(chunk);
        },
      }),
    );
  class TurnTransport extends DefaultChatTransport<UIMessage> {
    override async sendMessages(
      options: Parameters<DefaultChatTransport<UIMessage>["sendMessages"]>[0],
    ): Promise<ReadableStream<UIMessageChunk>> {
      const stream = await super.sendMessages(options);
      read.observer?.opened();
      return observed(stream);
    }
    override async reconnectToStream(
      options: Parameters<DefaultChatTransport<UIMessage>["reconnectToStream"]>[0],
    ): Promise<ReadableStream<UIMessageChunk> | null> {
      const stream = await super.reconnectToStream(options);
      read.observer?.reconnected(stream !== null);
      return stream && observed(stream);
    }
  }
  return new TurnTransport({
    credentials: "include",
    headers: read.headers,
    prepareSendMessagesRequest: (request) => ({
      api: chatPath(transport()),
      body: read.body(request),
    }),
    prepareReconnectToStreamRequest: ({ id }) => ({
      api: chatPath(transport(), `/sessions/${id}/stream`),
    }),
  });
}
