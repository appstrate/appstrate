// SPDX-License-Identifier: Apache-2.0

/**
 * What an agent asks the person its run acts for (`ask_user`), in a chat message or in any other run
 * this platform hosts. The call ends its run, `input_required`, with no response; the run that
 * continues it opens on the response.
 */

import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import { transcriptEntries } from "@appstrate/db/schema";
import type { ClientTool } from "@appstrate/core/client-tools";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import {
  ASK_USER_TOOL_NAME,
  QUESTION_REPLY_FORMS,
  askedQuestions,
  questionOutcome,
  type AskedQuestion,
  type QuestionAnswer,
  type QuestionOutcome,
  type QuestionReply,
} from "@appstrate/core/question";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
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

/**
 * Whether a run holding `tools` may ask: its agent selects the tool by its name, neither `"*"` nor the
 * default selection holding it, and its space does not block it.
 */
export function holdsAskUser(tools: ToolHoldings): boolean {
  const held = tools.get(PLATFORM_INTEGRATION_ID);
  return held instanceof Set && held.has(ASK_USER_TOOL_NAME);
}

export interface Question {
  callId: string;
  questions: AskedQuestion[];
}

type ToolCallPart = Extract<
  Extract<TranscriptEntryBody, { role: "assistant" }>["parts"][number],
  { type: "tool_call" }
>;

/** The calls among the entries of one run that `counts` and nothing answers, by id. */
export function pendingCalls(
  entries: readonly TranscriptEntryBody[],
  counts: (call: ToolCallPart) => boolean | undefined,
): Map<string, ToolCallPart> {
  const pending = new Map<string, ToolCallPart>();
  for (const entry of entries) {
    if (entry.kind !== "message") continue;
    if (entry.role === "assistant") {
      for (const part of entry.parts) {
        if (part.type === "tool_call" && counts(part)) pending.set(part.id, part);
      }
    } else if (entry.role === "tool") {
      for (const part of entry.parts) pending.delete(part.id);
    }
  }
  return pending;
}

/** The first question among the entries of one run that nothing answers. */
export function openQuestion(entries: readonly TranscriptEntryBody[]): Question | undefined {
  const [call] = pendingCalls(entries, ({ question }) => question).values();
  return call && { callId: call.id, questions: askedQuestions(call.arguments) };
}

/** The question a run's last message asks, however the run ended. */
export const questionOf = async (
  scope: OrgScope,
  runId: string,
  executor: DbOrTx = db,
): Promise<Question | undefined> => openQuestion(await listLastCalls(scope, runId, executor));

export const badAnswer = (detail: string, param = "answer") => invalidRequest(detail, param);

/** Refuse a reply that does not fit the questions asked, naming the `param` that gave it. */
export function checkReply(
  questions: readonly AskedQuestion[],
  reply: QuestionReply,
  param?: string,
): void {
  if ("skipped" in reply) return;
  const { answers } = reply;
  if (answers.length !== questions.length) {
    throw badAnswer(
      `${questions.length} answers are expected and ${answers.length} given: ${QUESTION_REPLY_FORMS}.`,
      param,
    );
  }
  if (answers.every(({ choices, text }) => !choices && text === undefined)) {
    throw badAnswer(
      "At least one question must be answered: send `skipped` to answer none.",
      param,
    );
  }
  for (const [i, { choices = [] }] of answers.entries()) {
    const { choices: offered = [], multiple } = questions[i]!;
    const labels = new Set(offered.map(({ label }) => label));
    if (new Set(choices).size !== choices.length || choices.some((label) => !labels.has(label))) {
      throw badAnswer(`Answer ${i + 1} names a choice that question does not offer.`, param);
    }
    if (choices.length > 1 && !multiple) {
      throw badAnswer(`Question ${i + 1} takes one choice.`, param);
    }
  }
}

const saidOf = ({ choices, text }: QuestionAnswer): string =>
  [
    ...(choices ? [`Chosen: ${choices.join("; ")}`] : []),
    ...(text !== undefined ? [`Written: ${text}`] : []),
  ].join("\n") || "No answer.";

/** What was answered to each question, in their order, each under its `title`. */
export const answersText = (
  answers: readonly QuestionAnswer[],
  title: (i: number) => string = () => "",
): string => answers.map((answer, i) => `${i + 1}. ${title(i)}${saidOf(answer)}`).join("\n");

/** The questions and what was said to them, in those words alone: what names a conversation opened on it. */
export const exchangeWords = (
  questions: readonly AskedQuestion[],
  outcome: QuestionOutcome,
): string =>
  questions
    .map(({ question }, i) => {
      const { choices = [], text } = ("answers" in outcome && outcome.answers[i]) || {};
      return `${question} ${[...choices, ...(text ? [text] : [])].join(", ")}`.trim();
    })
    .join("\n");

function outcomeText(questions: readonly AskedQuestion[], outcome: QuestionOutcome): string {
  if ("in_message" in outcome) return "Answered by the message that follows.";
  if ("skipped" in outcome) {
    return (
      "No answer: go on without asking it again. Take the most likely reading and say which one you " +
      "took, or say what cannot be done without the answer."
    );
  }
  return `Answered.\n${answersText(outcome.answers, (i) => `${questions[i]!.question}\n`)}`;
}

/** What the run that continues the one that asked opens on: `answer`, or the message that follows. */
export function openingResponse(
  { callId, questions }: Question,
  answer: QuestionOutcome = { in_message: true },
): TranscriptEntryBody {
  if (!("in_message" in answer)) checkReply(questions, answer);
  return {
    kind: "message",
    role: "tool",
    parts: [
      {
        type: "tool_call_response",
        id: callId,
        name: ASK_USER_TOOL_NAME,
        response: {
          content: [{ type: "text", text: outcomeText(questions, answer) }],
          ...answer,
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

const toolMessagesOf = ({ orgId }: OrgScope, runId: string) => [
  eq(transcriptEntries.runId, runId),
  eq(transcriptEntries.orgId, orgId),
  eq(transcriptEntries.kind, "message"),
  sql`${transcriptEntries.entry} ->> 'role' = 'tool'`,
];

/** The first `count` tool messages of the run `runId`: what it opened on comes before its own. */
export async function openingResponses(
  scope: OrgScope,
  runId: string,
  count: number,
  executor: DbOrTx,
): Promise<TranscriptEntryBody[]> {
  const rows = await executor
    .select({ entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(and(...toolMessagesOf(scope, runId)))
    .orderBy(asc(transcriptEntries.id))
    .limit(count);
  return rows.map(({ entry }) => entry);
}

/**
 * How the run `runId` answered the one it continued: the first response to a question of its
 * transcript, which an application's results of its own calls may come before. A run answers none
 * of the questions it asks itself.
 */
export async function openingAnswer(
  scope: OrgScope,
  runId: string,
  executor: DbOrTx = db,
): Promise<QuestionOutcome | undefined> {
  const [response] = await executor
    .select({ entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(
      and(
        ...toolMessagesOf(scope, runId),
        sql`${transcriptEntries.entry} -> 'parts' -> 0 ->> 'name' = ${ASK_USER_TOOL_NAME}`,
      ),
    )
    .orderBy(asc(transcriptEntries.id))
    .limit(1);
  return recordedOutcome(response?.entry);
}
