// SPDX-License-Identifier: Apache-2.0

/**
 * What an agent asks the person its run acts for (`ask_user`), in a chat message or in any other run
 * this platform hosts. The call ends its run, `input_required`, with no response; the run that
 * continues it opens on the response.
 */

import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import { transcriptEntries } from "@appstrate/db/schema";
import type { ClientTool } from "@appstrate/core/client-tools";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import {
  ANSWER_TEXT_MAX_CHARS,
  ASK_USER_TOOL_NAME,
  askedQuestions,
  questionOutcome,
  type AskedQuestion,
  type QuestionAnswer,
  type QuestionOutcome,
  type QuestionReply,
} from "@appstrate/core/question";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import type { DbOrTx } from "../lib/db-helpers.ts";
import type { OrgScope } from "../lib/scope.ts";
import { invalidRequest } from "../lib/errors.ts";
import type { ToolHoldings } from "./run-tree.ts";
import { listLastCalls } from "./state/transcript.ts";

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
                "theirs to write. They always have a box for their own words, so no choice says " +
                '"Other", "Several of these" or "I\'ll describe it"',
            ),
          multiple: z.boolean().optional().describe("Several choices may be taken together"),
        }),
      )
      .min(1)
      .max(QUESTIONS_MAX),
  }),
);

const ASK_USER_DESCRIPTION =
  "Ask the person you work for. You stop on this call, and start again on what they answered: they " +
  "may take a choice you give, write their own answer, or give none. If another agent launched you, " +
  "it receives the questions.\n\n" +
  "They may take days. First do everything that does not depend on the answer, and publish the files " +
  "you will need later: your workspace is gone when you start again.\n\n" +
  "Ask when your next step depends on what only they know or decide: a request that can be read two " +
  "ways leading to different work, a choice that costs something to undo, a detail nobody else has. " +
  "What a tool can find, find yourself; what they told you already, or asked you to do, act on. " +
  "Never ask for a password, a key or a code.\n\n" +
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

/** The same of a run, by the tools it holds: one its space blocks is not among them. */
export function holdsAskUser(tools: ToolHoldings): boolean {
  const held = tools.get(PLATFORM_INTEGRATION_ID);
  return held !== undefined && held !== "*" && held.has(ASK_USER_TOOL_NAME);
}

export interface Question {
  callId: string;
  questions: AskedQuestion[];
}

/** The first question among the entries of one run that nothing answers. */
function unanswered(entries: readonly TranscriptEntry[]): Question | undefined {
  const pending = new Map<string, Question>();
  for (const entry of entries) {
    if (entry.kind !== "message") continue;
    if (entry.role === "assistant") {
      for (const part of entry.parts) {
        if (part.type !== "tool_call" || !part.question) continue;
        pending.set(part.id, { callId: part.id, questions: askedQuestions(part.arguments) });
      }
    } else if (entry.role === "tool") {
      for (const part of entry.parts) pending.delete(part.id);
    }
  }
  return pending.values().next().value;
}

/** The question a run's last message asks, however the run ended. */
export const questionOf = async (
  scope: OrgScope,
  runId: string,
  executor: DbOrTx = db,
): Promise<Question | undefined> => unanswered(await listLastCalls(scope, runId, executor));

export const badAnswer = (detail: string) => invalidRequest(detail, "answer");

/** Refuse a reply that does not fit the questions asked. */
export function checkReply(questions: readonly AskedQuestion[], reply: QuestionReply): void {
  if ("skipped" in reply) return;
  const { answers } = reply;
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

/** The reply a text alone makes: a free answer to the one question asked. */
export function textReply(questions: readonly AskedQuestion[], text: string): QuestionReply {
  if (questions.length !== 1) {
    throw badAnswer(
      `A text answers one question and ${questions.length} were asked: send ` +
        '`{ "answers": [{ "choices": [...], "text": "..." }, ...] }`, one item per question, in ' +
        "their order.",
    );
  }
  const said = text.trim();
  if (!said) throw badAnswer("The answer is empty.");
  if (said.length > ANSWER_TEXT_MAX_CHARS) {
    throw badAnswer(`An answer holds ${ANSWER_TEXT_MAX_CHARS} characters at most.`);
  }
  return { answers: [{ text: said }] };
}

const saidOf = ({ choices, text }: QuestionAnswer): string =>
  [
    ...(choices ? [`Chosen: ${choices.join("; ")}`] : []),
    ...(text !== undefined ? [`Written: ${text}`] : []),
  ].join("\n") || "No answer.";

function outcomeText(questions: readonly AskedQuestion[], outcome: QuestionOutcome): string {
  if ("in_message" in outcome) return "Answered by the message that follows.";
  if ("skipped" in outcome) {
    return (
      "No answer: go on without asking it again. Take the most likely reading and say which one you " +
      "took, or say what cannot be done without the answer."
    );
  }
  return [
    "Answered.",
    ...questions.map(({ question }, i) => `${i + 1}. ${question}\n${saidOf(outcome.answers[i]!)}`),
  ].join("\n");
}

/** The response to `question`, which the run that continues the one that asked opens on. */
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

/** The outcome `entry` records, when it is the response to a question. */
export function recordedOutcome(
  entry: TranscriptEntryBody | undefined,
): QuestionOutcome | undefined {
  const part = entry?.kind === "message" && entry.role === "tool" ? entry.parts[0] : undefined;
  return part?.name === ASK_USER_TOOL_NAME ? questionOutcome(part.response) : undefined;
}

/** How the run `runId` answered the one it continued, by its first entry. */
export async function openingAnswer(
  { orgId }: OrgScope,
  runId: string,
): Promise<QuestionOutcome | undefined> {
  const [first] = await db
    .select({ entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(and(eq(transcriptEntries.runId, runId), eq(transcriptEntries.orgId, orgId)))
    .orderBy(asc(transcriptEntries.id))
    .limit(1);
  return recordedOutcome(first?.entry);
}
