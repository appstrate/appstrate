// SPDX-License-Identifier: Apache-2.0

/**
 * A question the assistant asks the person in the chat: what its call holds, what the person sends
 * back, and what the transcript keeps of it. The call is a `tool_call` part marked `question`; the
 * message after the one that asked opens on its response.
 */

import { z } from "zod";

/** The tool of `@appstrate/platform` an assistant asks with. */
export const ASK_USER_TOOL_NAME = "ask_user";

/** The most a person writes in answer to one question. */
export const ANSWER_TEXT_MAX_CHARS = 4_000;

const askedSchema = z.object({
  questions: z.array(
    z.object({
      question: z.string(),
      choices: z.array(z.object({ label: z.string(), help: z.string().optional() })).optional(),
      /** Several choices may be taken together. */
      multiple: z.boolean().optional(),
    }),
  ),
});
export type AskedQuestion = z.infer<typeof askedSchema>["questions"][number];

/** The questions of a call's `arguments`; none when they are not a question's. */
export function askedQuestions(args: unknown): AskedQuestion[] {
  return askedSchema.safeParse(args).data?.questions ?? [];
}

/** The answer to one question: labels of its choices, the person's own words, or neither. */
const answerSchema = z.strictObject({
  choices: z.array(z.string()).min(1).optional(),
  text: z.string().trim().min(1).max(ANSWER_TEXT_MAX_CHARS).optional(),
});
export type QuestionAnswer = z.infer<typeof answerSchema>;

/** What the person answers on the card: one item per question, in their order, or nothing at all. */
export const questionReplySchema = z
  .strictObject({
    /** The message that asked. */
    turn_id: z.string().min(1),
    /** The `id` of its call. */
    call_id: z.string().min(1),
    answers: z.array(answerSchema).optional(),
    skipped: z.literal(true).optional(),
  })
  .refine(({ answers, skipped }) => (answers === undefined) !== (skipped === undefined), {
    error: "Either answers or skipped is required",
  });
export type QuestionReply = z.infer<typeof questionReplySchema>;

/** How a question was answered; `in_message`: by the person's message, which follows the response. */
const outcomeSchema = z.union([
  z.object({ answers: z.array(answerSchema) }),
  z.object({ skipped: z.literal(true) }),
  z.object({ in_message: z.literal(true) }),
]);
export type QuestionOutcome = z.infer<typeof outcomeSchema>;

/** The outcome the `response` to a question holds, beside the `content` its model reads. */
export function questionOutcome(response: unknown): QuestionOutcome | undefined {
  return outcomeSchema.safeParse(response).data;
}
