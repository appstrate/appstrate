// SPDX-License-Identifier: Apache-2.0

/**
 * A question an agent asks the person its run acts for: what its call holds, what is answered, and
 * what the transcript keeps of it. The call is a `tool_call` part marked `question`; the run that
 * continues the one that asked opens on its response.
 */

import { z } from "zod";
import { isPlainObject } from "./safe-json.ts";

/** The tool of `@appstrate/platform` an agent asks with. */
export const ASK_USER_TOOL_NAME = "ask_user";

/** The most that is written in answer to one question. */
export const ANSWER_TEXT_MAX_CHARS = 4_000;

const askedQuestionSchema = z.object({
  question: z.string(),
  choices: z.array(z.object({ label: z.string(), help: z.string().optional() })).optional(),
  /** Several choices may be taken together. */
  multiple: z.boolean().optional(),
});
const askedSchema = z.object({ questions: z.array(askedQuestionSchema) });
export type AskedQuestion = z.infer<typeof askedQuestionSchema>;

/** The questions of a call's `arguments`; none when they are not a question's. */
export function askedQuestions(args: unknown): AskedQuestion[] {
  return askedSchema.safeParse(args).data?.questions ?? [];
}

/** The answer to one question: labels of its choices, words of one's own, or neither. */
const answerSchema = z.strictObject({
  choices: z.array(z.string()).min(1).optional(),
  text: z.string().trim().min(1).max(ANSWER_TEXT_MAX_CHARS).optional(),
});
export type QuestionAnswer = z.infer<typeof answerSchema>;

/** The fields of a reply, for a body that takes it beside others: read by {@link questionReplySchema}. */
export const questionReplyShape = z.strictObject({
  answers: z.array(answerSchema).optional(),
  skipped: z.literal(true).optional(),
});
type ReplyShape = z.infer<typeof questionReplyShape>;

const saysOne = ({ answers, skipped }: ReplyShape): boolean =>
  (answers === undefined) !== (skipped === undefined);
const NEITHER_OR_BOTH = { error: "Either answers or skipped is required" };

/** The reply to a question: one item per question asked, in their order, or none at all. */
export type QuestionReply = { answers: QuestionAnswer[] } | { skipped: true };

const replyOf = ({ answers }: ReplyShape): QuestionReply =>
  answers ? { answers } : { skipped: true };

/** A run asks one question at most, so a reply beside the run's id names no call. */
export const questionReplySchema = questionReplyShape
  .refine(saysOne, NEITHER_OR_BOTH)
  .transform(replyOf);

/** What an answer may be, told to whoever gives one from a program or a tool call. */
export const QUESTION_REPLY_FORMS =
  '`{ "answers": [{ "choices": ["<label>"], "text": "<own words>" }] }`, one item per question in ' +
  'their order; `{ "skipped": true }` to have it go on without an answer; or a text, for a single ' +
  "question";

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The reply `given` in one of {@link QUESTION_REPLY_FORMS}, a structured one as a value or as its
 * JSON; `undefined` for none. A text is the answer to one question: `checkReply` of the platform
 * refuses it for several.
 */
export function readQuestionReply(given: unknown): QuestionReply | undefined {
  const value = typeof given === "string" ? parsedJson(given) : given;
  const structured = isPlainObject(value) && ("answers" in value || "skipped" in value);
  const reply = structured || typeof given !== "string" ? value : { answers: [{ text: given }] };
  return questionReplySchema.safeParse(reply).data;
}

/** A reply given on a card of the chat, which says which of the conversation's questions it is for. */
export const chatQuestionReplySchema = questionReplyShape
  .extend({
    /** The message that asked. */
    turn_id: z.string().min(1),
    /** The `id` of its call. */
    call_id: z.string().min(1),
  })
  .refine(saysOne, NEITHER_OR_BOTH)
  .transform(({ turn_id, call_id, ...reply }) => ({ turn_id, call_id, ...replyOf(reply) }));
export type ChatQuestionReply = z.infer<typeof chatQuestionReplySchema>;

/** A reply given in the chat to the question of an agent the conversation launched. */
export const agentQuestionReplySchema = questionReplyShape
  .extend({
    /** The run that asked. */
    runId: z.string().min(1),
  })
  .refine(saysOne, NEITHER_OR_BOTH)
  .transform(({ runId, ...reply }) => ({ runId, reply: replyOf(reply) }));
export type AgentQuestionReply = z.input<typeof agentQuestionReplySchema>;

const givenReplySchemas = [
  z.object({ answers: z.array(answerSchema) }),
  z.object({ skipped: z.literal(true) }),
] as const;

/** What a message keeps of a reply to an agent: the questions as they were asked, and the reply. */
export const answeredAgentShape = {
  /** The run that asked. */
  runId: z.string().min(1),
  /** The display name of its agent. */
  agent: z.string(),
  questions: z.array(askedQuestionSchema).min(1),
  reply: z.union(givenReplySchemas),
};

/** How a question was answered; `in_message`: by the message that follows the response. */
const outcomeSchema = z.union([...givenReplySchemas, z.object({ in_message: z.literal(true) })]);
export type QuestionOutcome = z.infer<typeof outcomeSchema>;

/** The outcome the `response` to a question holds, beside the `content` its model reads. */
export function questionOutcome(response: unknown): QuestionOutcome | undefined {
  return outcomeSchema.safeParse(response).data;
}
