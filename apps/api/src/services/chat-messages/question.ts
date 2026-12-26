// SPDX-License-Identifier: Apache-2.0

/**
 * What the assistant asks the person (`ask_user`). The call ends its message, as a success, with no
 * response: the question is open for as long as that message is the conversation's head. The next
 * one opens on the response, whoever writes it first, and nothing else does: the claim of a message
 * stores it (`claim.ts`).
 */

import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { runs } from "@appstrate/db/schema";
import type { ClientTool } from "@appstrate/core/client-tools";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import {
  ASK_USER_TOOL_NAME,
  askedQuestions,
  questionOutcome,
  type AskedQuestion,
  type QuestionAnswer,
  type QuestionOutcome,
  type QuestionReply,
} from "@appstrate/core/question";
import {
  QUESTION_ANSWERED_REASON,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import type { DbOrTx } from "../../lib/db-helpers.ts";
import { conflict, invalidRequest } from "../../lib/errors.ts";
import { listLastCalls } from "../state/transcript.ts";
import type { ConversationRef } from "./conversation.ts";
import { firstEntries, headMoved, headOf, onPath, pathTo, turnInFlight } from "./path.ts";

const QUESTIONS_MAX = 4;
const QUESTION_MAX_CHARS = 300;
const CHOICES_MIN = 2;
const CHOICES_MAX = 6;
const LABEL_MAX_CHARS = 80;
const HELP_MAX_CHARS = 200;

const { $schema: _dialect, ...askUserParameters } = z.toJSONSchema(
  z.strictObject({
    questions: z
      .array(
        z.strictObject({
          question: z.string().min(1).max(QUESTION_MAX_CHARS),
          choices: z
            .array(
              z.strictObject({
                label: z.string().min(1).max(LABEL_MAX_CHARS),
                help: z
                  .string()
                  .min(1)
                  .max(HELP_MAX_CHARS)
                  .optional()
                  .describe("One line, only when the label does not say enough"),
              }),
            )
            .min(CHOICES_MIN)
            .max(CHOICES_MAX)
            .optional()
            .describe(
              "The likely answers, each one complete by itself. Leave it out when the answer is " +
                "theirs to write. The card always has a box for their own words, so no choice says " +
                '"Other", "Several of these" or "I\'ll describe it"',
            ),
          multiple: z.boolean().optional().describe("Several choices may be taken together"),
        }),
      )
      .min(1)
      .max(QUESTIONS_MAX),
  }),
);

export const ASK_USER_DESCRIPTION =
  "Ask the user, and wait for them: your message ends on this call, and the next one opens on what " +
  "they answered. They get a card where they take one of the choices you give or write their own " +
  "answer, and may skip it.\n\n" +
  "Ask when your next step depends on what only they know or decide: a request that can be read two " +
  "ways leading to different work, a choice that costs something to undo, a detail nobody else has. " +
  "Do not ask what a tool can find, what they told you already, or leave for what they just asked. " +
  "A missing connection has a card of its own: do not ask about it here. Never ask for a password, a " +
  "key or a code.\n\n" +
  `One call per step, holding everything you need to know: 1 to ${QUESTIONS_MAX} questions. A ` +
  `question holds \`question\` (${QUESTION_MAX_CHARS} characters at most) and, unless the answer is ` +
  `theirs to write, ${CHOICES_MIN} to ${CHOICES_MAX} \`choices\` (a \`label\` of ${LABEL_MAX_CHARS} ` +
  `characters at most, \`help\` of ${HELP_MAX_CHARS}) and \`multiple\`; nothing else. They can always ` +
  "write instead of choosing: every choice is an answer you can act on, never a way to say they will write.";

export const ASK_USER_TOOL: ClientTool = {
  name: ASK_USER_TOOL_NAME,
  description: ASK_USER_DESCRIPTION,
  parameters: askUserParameters,
};

/** Whether an agent selects the tool: by its name, neither `"*"` nor the default selection holds it. */
export const selectsAskUser = (manifest: Record<string, unknown>): boolean =>
  parseManifestIntegrations(manifest).some(
    ({ id, tools }) =>
      id === PLATFORM_INTEGRATION_ID && Array.isArray(tools) && tools.includes(ASK_USER_TOOL_NAME),
  );

export interface Question {
  /** The message that asked. */
  turnId: string;
  callId: string;
  questions: AskedQuestion[];
}

/** The first question among the entries of one message that nothing answers. */
function unanswered(entries: readonly TranscriptEntry[]): Question | undefined {
  const pending = new Map<string, Question>();
  for (const entry of entries) {
    if (entry.kind !== "message") continue;
    if (entry.role === "assistant") {
      for (const part of entry.parts) {
        if (part.type !== "tool_call" || !part.question) continue;
        const questions = askedQuestions(part.arguments);
        pending.set(part.id, { turnId: entry.turn_id, callId: part.id, questions });
      }
    } else if (entry.role === "tool") {
      for (const part of entry.parts) pending.delete(part.id);
    }
  }
  return pending.values().next().value;
}

const questionClosed = () =>
  conflict(
    "chat_question_closed",
    "The message that asked this question was stopped or failed: it takes no answer any more.",
  );

export const badAnswer = (detail: string) => invalidRequest(detail, "answer");

/**
 * The question the message `turnId` ended on, by the entries of its conversation; `undefined` when
 * it asked none, was stopped, or has not ended.
 */
export function openQuestion(
  entries: readonly TranscriptEntry[],
  turnId: string | null,
): Question | undefined {
  const own = entries.filter((entry) => entry.turn_id === turnId);
  const end = own.findLast((entry) => entry.kind === "step" && entry.type === "turn_end");
  const reason = end?.kind === "step" ? end.data.finish_reason : undefined;
  return reason === "stop" || reason === "deadline" ? unanswered(own) : undefined;
}

/** Whether the head `runId` of a conversation, once ended, waits for the person's answer. */
export async function awaitsAnswer(
  orgId: string,
  runId: string | null,
  executor: DbOrTx = db,
): Promise<boolean> {
  if (runId === null) return false;
  const [run] = await executor.select({ status: runs.status }).from(runs).where(eq(runs.id, runId));
  // Only a message that succeeded waits: one stopped or failed takes no answer any more.
  if (run?.status !== "success") return false;
  return unanswered(await listLastCalls({ orgId }, runId, executor)) !== undefined;
}

/** Refuse a reply that does not fit the questions asked. */
export function checkReply({ callId, questions }: Question, reply: QuestionReply): void {
  if (reply.call_id !== callId) throw badAnswer("This message asked no such question.");
  const { answers } = reply;
  if (!answers) return;
  if (answers.length !== questions.length) {
    throw badAnswer(`${questions.length} answers are expected, one per question, in their order.`);
  }
  if (answers.every(({ choices, text }) => !choices && text === undefined)) {
    throw badAnswer("At least one question must be answered: send `skipped` to answer none.");
  }
  for (const [i, { choices = [] }] of answers.entries()) {
    const { choices: offered = [], multiple } = questions[i]!;
    const labels = new Set(offered.map(({ label }) => label));
    if (new Set(choices).size !== choices.length || choices.some((label) => !labels.has(label))) {
      throw badAnswer(`Answer ${i + 1} names a choice that question does not offer.`);
    }
    if (choices.length > 1 && !multiple) {
      throw badAnswer(`Question ${i + 1} takes one choice.`);
    }
  }
}

const saidOf = ({ choices, text }: QuestionAnswer): string =>
  [
    ...(choices ? [`Chosen: ${choices.join("; ")}`] : []),
    ...(text !== undefined ? [`Written: ${text}`] : []),
  ].join("\n") || "No answer.";

function outcomeText(questions: readonly AskedQuestion[], outcome: QuestionOutcome): string {
  if ("in_message" in outcome) {
    return "The user answered with a message of their own, which follows.";
  }
  if ("skipped" in outcome) {
    return (
      "The user chose not to answer. Do not ask it again: go on with the most likely reading and " +
      "say which one you took, or say what cannot be done without the answer."
    );
  }
  return [
    "The user answered.",
    ...questions.map(({ question }, i) => `${i + 1}. ${question}\n${saidOf(outcome.answers[i]!)}`),
  ].join("\n");
}

/** The response to `question`, which the message after it opens on. */
export function answerEntry(
  { callId, questions }: Question,
  outcome: QuestionOutcome,
): TranscriptEntryBody {
  return {
    kind: "message",
    role: "tool",
    parts: [
      {
        type: "tool_call_response",
        id: callId,
        name: ASK_USER_TOOL_NAME,
        response: {
          content: [{ type: "text", text: outcomeText(questions, outcome) }],
          ...outcome,
        },
        is_error: false,
      },
    ],
  };
}

export const replyOutcome = ({ answers }: QuestionReply): QuestionOutcome =>
  answers ? { answers } : { skipped: true };

/** What the model is asked after an answer given on the card: a request ends on words, not a result. */
export const answeredStep = (): Extract<TranscriptEntryBody, { kind: "step" }> => ({
  kind: "step",
  type: "reprompt",
  level: "info",
  data: {
    reason: QUESTION_ANSWERED_REASON,
    text:
      `Appstrate wrote this, not the user: what they answered is the result of your ` +
      `\`${ASK_USER_TOOL_NAME}\` call, just above. Carry on with what they asked.`,
  },
});

/** The outcome `entry` records, when it is the response to a question. */
export function recordedOutcome(
  entry: TranscriptEntryBody | undefined,
): QuestionOutcome | undefined {
  const part = entry?.kind === "message" && entry.role === "tool" ? entry.parts[0] : undefined;
  return part?.name === ASK_USER_TOOL_NAME ? questionOutcome(part.response) : undefined;
}

/** A question answered already: by the message `turnId`, and how. */
export interface AnsweredQuestion {
  turnId: string;
  answered: QuestionOutcome;
}

/**
 * What became of the question `reply` answers, which is not, or no longer, that of the head: the
 * answer that came first, else the refusal of this one.
 */
export async function answeredBefore(
  { orgId, sessionId }: ConversationRef,
  reply: QuestionReply,
): Promise<AnsweredQuestion> {
  const path = pathTo(orgId, headOf(orgId, sessionId));
  const messageOf = and(eq(runs.orgId, orgId), eq(runs.messageSessionId, sessionId));
  const [asking] = await db
    .select({ status: runs.status, onPath: onPath(runs.id, path) })
    .from(runs)
    .where(and(eq(runs.id, reply.turn_id), messageOf));
  if (!asking) throw badAnswer("This conversation has no such message.");
  if (!TERMINAL_RUN_STATUSES.has(asking.status)) throw turnInFlight();
  const question = unanswered(await listLastCalls({ orgId }, reply.turn_id));
  if (question?.callId !== reply.call_id) throw badAnswer("This message asked no such question.");
  if (asking.status !== "success") throw questionClosed();
  if (!asking.onPath) throw headMoved();
  const [next] = await db
    .select({ id: runs.id, status: runs.status, opening: firstEntries(1) })
    .from(runs)
    .where(and(eq(runs.previousRunId, reply.turn_id), messageOf, onPath(runs.id, path)));
  const answered = recordedOutcome(next?.opening[0]);
  if (next && answered) return { turnId: next.id, answered };
  // Nothing follows it: the message that answered was just taken back, and it is open again.
  throw !next || !TERMINAL_RUN_STATUSES.has(next.status) ? turnInFlight() : headMoved();
}
