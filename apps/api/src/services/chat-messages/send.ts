// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /api/orgs/:orgId/chat` — a person's message, or their answer to a question, and the run that
 * answers it. Answers `202` once the message is stored; the run then goes on in this process,
 * independently of any connection, and the client follows the conversation's transcript. An answer
 * that comes after another one opens nothing: `200`, with the one that counts.
 */

import type { Context } from "hono";
import type { RunMessageChoices } from "@appstrate/db/schema";
import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import { ApiError } from "@appstrate/core/api-errors";
import type { ChatSendBody } from "@appstrate/core/chat-contract";
import type {
  ChatQuestionAnswered,
  ChatTurnAccepted,
} from "@appstrate/shared-types/chat/attachments";
import {
  conversationOrigin,
  readableSpaceIds,
} from "@appstrate/shared-types/chat/conversation-spaces";
import { ianaTimeZone } from "../../lib/time-zone.ts";
import { connectOfferPolicyFromRequest } from "../../lib/connect-offer-policy.ts";
import type { AppEnv } from "../../types/index.ts";
import { trackAudit } from "../audit.ts";
import { authorOfRequest } from "./author.ts";
import { ensureSession, titleFromText } from "./conversation.ts";
import { launchMessage, sentTexts, type MessageRequest, type StartedMessage } from "./launch.ts";
import { normalizeChatLocale } from "./prompt.ts";
import { titleFirstTurn } from "./title.ts";
import { messageEnded } from "./wake.ts";

/** What a send chose besides its model, kept on its run for the messages the platform opens. */
function sentChoices(c: Context<AppEnv>, body: ChatSendBody): Omit<RunMessageChoices, "pins"> {
  const locale = c.req.header("X-Chat-Locale");
  // Dropped unless it is one: the header is client-supplied, and the model is told it.
  const { data: timeZone } = ianaTimeZone.safeParse(c.req.header("X-Chat-Time-Zone"));
  return {
    ...(locale !== undefined ? { locale: normalizeChatLocale(locale) } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(body.inline_runs_use_chat_model !== undefined
      ? { inlineRunsUseChatModel: body.inline_runs_use_chat_model }
      : {}),
    ...(body.context_all_spaces !== undefined ? { contextAllSpaces: body.context_all_spaces } : {}),
  };
}

/** All of it is kept, blank or not: its size alone is judged, before anything is read or written. */
function assertMessageSize(message: ChatSendBody["message"]): void {
  if (Buffer.byteLength(sentTexts(message).join("")) <= AGENT_MESSAGE_MAX_BYTES) return;
  throw new ApiError({
    status: 400,
    code: "message_too_large",
    title: "Message Too Large",
    detail: `A message takes a text of ${AGENT_MESSAGE_MAX_BYTES} bytes at most in UTF-8.`,
    param: "message",
  });
}

export async function sendMessage(
  c: Context<AppEnv>,
  body: ChatSendBody,
  runLoop?: MessageRequest["runLoop"],
): Promise<Response> {
  const author = await authorOfRequest(c);
  assertMessageSize(body.message);
  const { reachable, user, org } = author;
  const conversation = { orgId: org.id, sessionId: body.id };
  const asksOrigin = body.spaceId !== undefined || body.restricted === true;
  const launched = await launchMessage({
    author,
    chatSessionId: body.id,
    conversation: ensureSession(
      body.id,
      org.id,
      user.id,
      readableSpaceIds(reachable),
      {
        ...(body.pins !== undefined ? { pinnedSkills: body.pins } : {}),
        ...(body.skill_discovery !== undefined ? { skillDiscovery: body.skill_discovery } : {}),
      },
      asksOrigin ? () => conversationOrigin(reachable, body) : undefined,
    ),
    choices: sentChoices(c, body),
    model: {
      ...(body.modelId !== undefined ? { modelId: body.modelId } : {}),
      ...(body.generation !== undefined ? { generation: body.generation } : {}),
    },
    requestId: c.get("requestId"),
    connectOffers: connectOfferPolicyFromRequest(
      c,
      new Set(reachable.find((space) => space.personal)?.permissions),
    ),
    opening: {
      message: body.message,
      answer: body.answer,
      replaces: body.replaces_turn_id,
      headRunId: body.head_turn_id,
    },
    ...(runLoop ? { runLoop } : {}),
  });
  if ("rejection" in launched) {
    const { status = 403, code, message } = launched.rejection;
    throw new ApiError({ status, code, title: "Usage not allowed", detail: message });
  }
  if ("answered" in launched) {
    const { turnId, answered } = launched.answered;
    return c.json({ turn_id: turnId, answered } satisfies ChatQuestionAnswered, 200);
  }
  const { started } = launched;
  void messageEnded(conversation, started);
  if (started.titleWords !== undefined) {
    void titleConversation({ ...conversation, userId: user.id }, started, started.titleWords);
  }
  const accepted: ChatTurnAccepted = {
    turn_id: started.runId,
    user_entry_id: started.prompt.id,
    uploads: started.uploads,
  };
  return c.json(accepted, 202);
}

/** Title the conversation from its first exchange, once that is answered. */
async function titleConversation(
  { orgId, sessionId, userId }: { orgId: string; sessionId: string; userId: string },
  { ended, titleModel }: StartedMessage,
  userText: string,
): Promise<void> {
  const outcome = await ended;
  if (!outcome) return;
  const titled = titleFirstTurn({
    sessionId,
    orgId,
    userId,
    derived: titleFromText(userText),
    userText,
    answerText: outcome.answerText,
    binding: titleModel.titleBinding,
    presetId: titleModel.presetId,
    credentialId: titleModel.credentialId,
  });
  // Written once per conversation: a process that stops waits for it.
  await trackAudit(titled);
}
