// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's run tools: `start_run`, declared by the platform and launched here, and
 * `continue_run`, a short call for the launch that continues the last run of an agent of the
 * conversation. Each only settles what to launch and where ({@link RunPlan}); one path launches.
 * The Pi loop refuses a call that breaks its tool's schema: only what a schema cannot say is judged
 * here.
 */

import {
  isStartRunTerminalStatus,
  launchStartRun,
  saysSomething,
  START_RUN_CHAT_RESUME,
  type InlineRunModel,
  type StartRunLaunch,
} from "@appstrate/core/start-run-client";
import { prefixedId } from "@appstrate/db/ids";
import { platformToolName, RUN_LAUNCH_WARNING_CODES } from "@appstrate/core/integration";
import {
  ANSWER_TEXT_MAX_CHARS,
  ASK_USER_TOOL_NAME,
  askedQuestions,
  QUESTION_REPLY_FORMS,
  readQuestionReply,
  type QuestionReply,
} from "@appstrate/core/question";
import {
  readAgentMessage,
  type AgentMessageDeclaration,
  type LaunchMessage,
} from "@appstrate/core/agent-message";
import { missingRequiredFields, type AgentLaunchInput } from "@appstrate/core/input-resolution";
import {
  defaultMcpSpaceId,
  projectActiveInSpaces,
  spaceIdRefusal,
} from "@appstrate/core/mcp-spaces";
import { encodePackageIdPath, parseScopedName } from "@appstrate/core/naming";
import { canComposeInline, canRunAgents } from "@appstrate/core/permissions";
import { unsafeSchema, untilAborted, type ExtensionFactory } from "@appstrate/runner-pi";
import { offerScopeOf } from "@appstrate/core/connect-offer";
import { ApiError, forbidden, type ProblemDetail } from "../../lib/errors.ts";
import type { LaunchOrigin } from "../../lib/internal-dispatch.ts";
import { continuedManifest } from "../asked-run.ts";
import type { AppstrateMcpAccess } from "../run-loop/tool-sources/appstrate-client.ts";
import { withLaunchOrigin } from "../run-launcher/platform-fetch.ts";
import { RunClosedError } from "../state/transcript.ts";
import type { AgentReply, AskedOfConversation } from "./agent-answer.ts";
import { sentText } from "@appstrate/shared-types/chat/message-text";
import { startRunStepsWithinTurnBudget } from "./run-budget.ts";
import type { AgentRun, InlineComposition } from "./owed-runs.ts";
import type { UserEntryBody } from "./user-entry.ts";
import { toPiToolResult, withTurnBudgetNote } from "@appstrate/runner-pi/platform-result";
import type { PiTurnBudget } from "./tool-result.ts";
import { recordResultSpaces, type TurnSpaces } from "./turn-spaces.ts";

export const START_RUN_TOOL = "start_run";
export const CONTINUE_RUN_TOOL = "continue_run";
/** `start_run` and `continue_run` as the model calls them. */
const START_RUN = `\`${platformToolName(START_RUN_TOOL)}\``;
const CONTINUE_RUN = `\`${platformToolName(CONTINUE_RUN_TOOL)}\``;

interface RunToolsContext {
  /** Where every request made here goes; the space rides in `X-Space-Id`, set per call. */
  access: AppstrateMcpAccess;
  organization: TurnSpaces;
  /** The parts of the message the turn answers; empty when it answers none. */
  userParts: UserEntryBody["parts"];
  signal: AbortSignal;
  turnBudget: PiTurnBudget;
  inlineRunModel?: InlineRunModel;
  opening?: OpeningRun | undefined;
}

type Payload = Record<string, unknown>;
interface RunToolSchema {
  properties?: Record<string, unknown>;
  required?: string[];
}
type TurnSpace = TurnSpaces["spaces"][number];

/** A file of the user's message the agent is not given, as the model reads it. */
interface FileNotSent {
  file: string;
  reason: string;
}

/** Where a run is launched, and every space the same call could name instead. */
interface LaunchSpace {
  space: TurnSpace;
  eligible: () => readonly TurnSpace[];
}

const ANSWER_TO_VALUES = ["user", "you"] as const;
type AnswerTo = (typeof ANSWER_TO_VALUES)[number];

/**
 * What a call launches, by the arguments of `start_run`, who its answer is for and the files of the
 * user's message it goes without, or why it launches nothing. `recompose` is what a launch refused
 * as composed gives the model to go on from the same run with a `start_run` of its own.
 */
type RunPlan =
  | { refusal: Payload }
  | {
      args: Payload;
      at: LaunchSpace;
      answerTo: AnswerTo;
      filesNotSent?: FileNotSent[];
      recompose?: Payload;
    };

/** The call a message opens on, made by the platform: `args` as `start_run` takes them. */
export interface OpeningRun {
  toolCallId: string;
  args: Payload;
  at: LaunchSpace;
  /** Its run, launched before the loop: the call only follows it. */
  launch: StartRunLaunch;
}

const ANSWER_TO_DESCRIPTION =
  "`user`: the user reads the agent's answer as it is and your turn ends there: you can write " +
  "nothing more, and a question of theirs that you gave to no agent stays unanswered. It suits " +
  "several agents called together too, and what must be explained (a failed run, a missing " +
  "connection, a file the agent was not given) comes back to you all the same. `you`: the answer " +
  "comes back to you and you go on. Never choose it only to present the answer: choose it when the " +
  "user's message also asks you something, when another agent needs this answer, or when you are " +
  "trying the agent yourself.";
const ANSWER_TO_PARAMETER = {
  type: "string",
  enum: ANSWER_TO_VALUES,
  description: ANSWER_TO_DESCRIPTION,
};

const continueRunParameters = (startRun: RunToolSchema) => ({
  type: "object",
  properties: {
    agent: {
      type: "string",
      description:
        "The agent to continue, by its name without the scope; an inline run, by its `display_name`.",
    },
    message: {
      type: "string",
      description:
        "The text to send in place of the user's message, when the agent must receive something " +
        "else: part of it is for you or for another agent, or you are the one talking to the agent.",
    },
    answer: {
      ...(startRun.properties?.answer as object | undefined),
      description:
        "The answer to the question the agent's last run ended on, when you know it or the user " +
        `gave it: ${QUESTION_REPLY_FORMS}.`,
    },
    connection_overrides: {
      ...(startRun.properties?.connection_overrides as object | undefined),
      description:
        "The connections to use instead, when the user names another or the call is refused over " +
        `one. As in ${START_RUN}'s. Write with it, in \`message\` or \`answer\`, what the agent is to ` +
        "receive, in the user's words: their last message may only name the connection.",
    },
    answer_to: ANSWER_TO_PARAMETER,
  },
  required: ["agent", "answer_to"],
  additionalProperties: false,
});

/** Judge the space of a launch: one of the turn's, where the caller may launch and read a run. */
function launchSpace(
  { spaces }: TurnSpaces,
  spaceId: unknown,
  inline: boolean,
): LaunchSpace | { refusal: Payload } {
  const canLaunch = ({ permissions }: TurnSpace) => {
    const has = (permission: string) => permissions.includes(permission);
    return has("mcp:read") && has("mcp:invoke") && canRunAgents(has);
  };
  const eligible = () =>
    spaces.filter(
      (space) =>
        canLaunch(space) && (!inline || canComposeInline((p) => space.permissions.includes(p))),
    );
  if (spaceId === undefined) {
    // The model asks the user which of these spaces, then launches again with it.
    const allowed = eligible();
    if (allowed.length > 0) return { refusal: { ...spaceIdRefusal(allowed, undefined) } };
  }
  const space = spaces.find(({ id }) => id === spaceId);
  if (spaceId !== undefined && !space) return { refusal: { ...spaceIdRefusal(spaces, spaceId) } };
  // REST rechecks the launch grants and can explain a missing inline authoring
  // permission together with the other spaces where the caller may compose.
  if (!space || !canLaunch(space)) {
    return {
      refusal: {
        code: "not_granted",
        error: "Your role does not allow launching and reading this run here.",
        granted_in: eligible().map(({ id, name }) => ({ id, name })),
      },
    };
  }
  return { space, eligible };
}

/** The client of a launch in `spaceId`, whose run records `from`. */
const launchClient = (
  { url, headers, fetch }: AppstrateMcpAccess,
  from: LaunchOrigin,
  spaceId: string,
) => ({
  origin: new URL(url).origin,
  headers: { ...headers, "x-space-id": spaceId },
  fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    withLaunchOrigin(from, () => fetch(input, init))) as typeof fetch,
});

/** The refusal of a launch, as the platform words it. */
function launchRefusal(payload: Payload): ApiError {
  const {
    type: _type,
    instance: _instance,
    request_id: _request,
    ...problem
  } = (payload.body ?? {}) as ProblemDetail;
  const { status, code, title, detail, param, retry_after: retryAfter, errors, ...rest } = problem;
  return new ApiError({
    status: status ?? 500,
    code: code ?? "internal_error",
    title: title ?? "Internal Server Error",
    detail: detail ?? "The agent could not be launched.",
    ...(param !== undefined ? { param } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    ...(errors ? { errors } : {}),
    extensions: rest,
  });
}

/**
 * Gives the agent that asked, in `spaceId`, what the person replied on its card: the run that
 * answers is launched as they gave it, by the message that holds the reply, before its loop opens on
 * the call. No model has a say in it. `message.opening`, which holds the reply, is stored by the
 * transaction that creates that run: neither is there without the other. Throws the platform's
 * refusal, which is the person's to read: the message is then not sent, and the question still open.
 */
export async function giveReply(
  access: AppstrateMcpAccess,
  organization: TurnSpaces,
  message: Required<Pick<LaunchOrigin, "runId" | "opening">>,
  { part, spaceId }: AgentReply,
  connectOffers: boolean,
): Promise<OpeningRun> {
  const at = launchSpace(organization, spaceId, false);
  if ("refusal" in at) throw forbidden("Your role does not allow launching this agent any more.");
  await organization.touch(spaceId);
  const toolCallId = prefixedId("call");
  const args = { kind: "answer", previous_response_id: part.runId, answer: part.reply };
  const launched = await launchStartRun(args, {
    ...launchClient(access, { ...message, toolCallId }, spaceId),
    connectOffers,
  });
  if (!launched.ok) {
    const refusal = launchRefusal(launched.step.payload);
    // The message itself, stopped or deleted meanwhile.
    if (refusal.code === "run_tree_parent_ended") throw new RunClosedError(message.runId);
    throw refusal;
  }
  return { toolCallId, args: { ...args, answer_to: "user" }, at, launch: launched.launch };
}

/**
 * `space_id` and `answer_to` are the chat's own: the shared launch refuses what it does not declare.
 * An answer goes where the run that asked is.
 */
async function planStart(
  { organization }: RunToolsContext,
  { space_id: explicit, answer_to: answerTo, ...args }: Payload,
): Promise<RunPlan> {
  const inline = args.kind === "inline";
  const continued = args.previous_response_id;
  const asked = typeof continued === "string" ? await organization.asked(continued) : undefined;
  const spaceId =
    explicit !== undefined
      ? explicit
      : asked && args.kind === "answer"
        ? asked.spaceId
        : defaultMcpSpaceId(organization.spaces, organization.originSpaceId, inline);
  const at = launchSpace(organization, spaceId, inline);
  return "refusal" in at ? at : { args, at, answerTo: answerTo as AnswerTo };
}

/** What an agent is launched with: the message it takes and its input, as its space sets it. */
interface AgentTakes {
  message: AgentMessageDeclaration | null;
  input: AgentLaunchInput;
}

/**
 * What the agent of `run` takes on the version the run ran; a version the caller cannot read is
 * refused as the platform says it.
 */
async function readAgentTakes(
  ctx: RunToolsContext,
  run: AgentRun,
  signal: AbortSignal,
): Promise<AgentTakes | { refusal: Payload }> {
  const path = `/api/packages/agents/${encodePackageIdPath(run.packageId)}?version=${encodeURIComponent(run.versionRef)}`;
  const { url, headers, fetch } = ctx.access;
  const response = await fetch(new URL(path, url).toString(), {
    headers: { ...headers, "x-space-id": run.spaceId },
    signal,
  });
  if (!response.ok) {
    return {
      refusal: { status: response.status, body: await response.json().catch(() => null) },
    };
  }
  return (await response.json()) as AgentTakes;
}

/** What the user attached, for `run`: one this very message launched was given its files then. */
const filesFor = ({ userParts, turnBudget }: RunToolsContext, { originRunId }: AgentRun) =>
  originRunId === turnBudget.runId ? [] : userParts.filter((part) => part.type === "file");

type AttachedFiles = ReturnType<typeof filesFor>;

/** Those of `files` that an agent which takes `takes` is given: all, or none and why. */
function placeFiles(
  files: AttachedFiles,
  takes: AgentMessageDeclaration | null,
): { files: AttachedFiles; filesNotSent: FileNotSent[] } {
  if (takes?.attachments) return { files, filesNotSent: [] };
  const reason = takes ? "the agent's message takes a text only" : "the agent takes no message";
  return {
    files: [],
    filesNotSent: files.map(({ name: file, uri }) => ({ file: file ?? uri, reason })),
  };
}

const messageOf = (text: string | undefined, files: AttachedFiles): LaunchMessage => ({
  ...(text !== undefined ? { text } : {}),
  ...(files.length > 0 ? { files: files.map(({ uri }) => uri) } : {}),
});

/**
 * The launch of an inline run that goes on from another, composed as that one was. What the message
 * says is the run's message when it takes one, under the same prompt, else its prompt; the files go
 * with it, read beside the prompt when its message takes none. What it took as input the exchange
 * holds. An answer the user reads as it is is a text: no `output` schema then.
 */
function inlineLaunch(
  { inlineRunModel }: RunToolsContext,
  { manifest: composed, prompt, modelId, generation, connectionOverrides }: InlineComposition,
  {
    text,
    attached,
    answerTo,
  }: { text: string | undefined; attached: AttachedFiles; answerTo: AnswerTo },
): Payload {
  const { output, ...manifest } = continuedManifest(composed);
  const takes = readAgentMessage(composed);
  const { files } = placeFiles(attached, takes);
  const beside = files.length > 0 ? [] : attached.map(({ uri }) => uri);
  const level = generation?.reasoning_level;
  return {
    manifest: answerTo === "user" || output === undefined ? manifest : { ...manifest, output },
    ...(takes ? { prompt, message: messageOf(text, files) } : { prompt: text }),
    ...(beside.length > 0 ? { context_files: beside } : {}),
    ...(connectionOverrides ? { connection_overrides: connectionOverrides } : {}),
    // The model the user chose for inline runs is the launch's to write.
    ...(!inlineRunModel && modelId ? { modelId } : {}),
    ...(!inlineRunModel && level ? { reasoning_level: level } : {}),
  };
}

/**
 * The refusal of an agent whose parameters lack a value, if they do: this tool sends none, and only
 * goes on with a run.
 */
function parametersRefusal(input: AgentLaunchInput, withStartRun: Payload): Payload | undefined {
  const { open, locked } = missingRequiredFields(input, { continuesRun: true });
  const named = (fields: string[]) => fields.map((name) => `\`${name}\``).join(", ");
  if (locked.length > 0) {
    return {
      code: "agent_requires_parameters",
      error: `This agent requires a value its space locks and leaves empty (${named(locked)}): no launch can give it. Tell the user that it is set in the agent's settings of that space.`,
    };
  }
  if (open.length > 0) {
    return {
      code: "agent_requires_parameters",
      error: `This agent requires more than a message (${named(open)}): use ${START_RUN} with the arguments in \`start_run\`, the \`message\`, and an \`input\` holding them all.`,
      ...withStartRun,
    };
  }
  return undefined;
}

/** What an answer to a run is, in the words of the user or of the model; none for a text it cannot be. */
function replyTo(
  { questions }: AskedOfConversation,
  attached: AttachedFiles,
  { answer, message }: { answer: QuestionReply | undefined; message: string | undefined },
): QuestionReply | undefined {
  if (answer) return answer;
  const answers =
    message !== undefined &&
    questions.length === 1 &&
    message.trim().length <= ANSWER_TEXT_MAX_CHARS &&
    // Beside files, a text may only announce them: it goes with them, as a message.
    attached.length === 0;
  return answers ? { answers: [{ text: message.trim() }] } : undefined;
}

/** The refusal of a call that answers nothing the agent asked, when it takes no message either. */
const answerRequired = ({ questions }: AskedOfConversation): Payload => ({
  code: "missing_argument",
  error: `The agent's last run asked a question that this call does not answer: write \`answer\`, ${QUESTION_REPLY_FORMS}. Ask the user for what only they know.`,
  arguments: ["answer"],
  question: { questions },
});

/** The refusal of a call that may answer a run and does not say which: `run` is the agent's last. */
async function ambiguousAnswer({ organization }: RunToolsContext, run: AgentRun) {
  const asks = run.status === "input_required";
  const waiting = await Promise.all(
    [...(run.waiting ?? []), ...(asks ? [run] : [])].map(async ({ id }) => ({
      previous_response_id: id,
      questions: (await organization.asked(id))?.questions,
    })),
  );
  const goOn = asks
    ? ""
    : " To go on from the agent's last run instead, which waits for no answer, write `message`.";
  return {
    code: "ambiguous_run_to_answer",
    error: `This agent has runs that wait for an answer, in \`waiting\`, and this call does not say which one it is for. Answer each with ${START_RUN}: \`kind: "answer"\`, its \`previous_response_id\` and \`answer\`. If you cannot tell which one the user means, ask them.${goOn}`,
    waiting,
  };
}

async function planContinue(
  ctx: RunToolsContext,
  call: {
    agent: string;
    message?: string;
    answer?: unknown;
    connection_overrides?: Record<string, string[]>;
    answer_to: AnswerTo;
  },
  signal: AbortSignal,
): Promise<RunPlan> {
  const { agent } = call;
  const lastRuns = await ctx.organization.lastRuns(agent);
  const run = lastRuns[0];
  if (!run) {
    return {
      refusal: {
        code: "no_run_to_continue",
        error: `No run of an agent named \`${agent}\` in this conversation: use ${START_RUN}.`,
      },
    };
  }
  if (lastRuns.length > 1) {
    const accepted = lastRuns.map(({ packageId }) => packageId);
    return {
      refusal: {
        code: "ambiguous_agent_name",
        error: `Several agents of this conversation have that name: give the full name in \`agent\`, ${accepted.map((id) => `\`${id}\``).join(" or ")}.`,
        arguments: ["agent"],
        accepted,
      },
    };
  }
  const written = call.message?.trim() ? call.message : undefined;
  const followsUp =
    written !== undefined && !saysSomething(call.answer) && run.status !== "input_required";
  if (run.waiting && !followsUp) return { refusal: await ambiguousAnswer(ctx, run) };
  const { inline } = run;
  const at = launchSpace(ctx.organization, run.spaceId, inline !== undefined);
  if ("refusal" in at) return at;
  if (!isStartRunTerminalStatus(run.status)) {
    return {
      refusal: {
        code: "previous_run_not_finished",
        error: `The agent is still working: its last run (\`${run.id}\`) can be continued once it has ended, and a new turn of this conversation then brings you its result.`,
      },
    };
  }

  if (inline && Object.keys(inline.manifest).length === 0) {
    return {
      refusal: {
        code: "previous_run_context_unavailable",
        error: `What this inline run was and did is no longer kept: use ${START_RUN} for another, whose \`prompt\` holds what it needs from the first.`,
      },
    };
  }

  const named = saysSomething(call.connection_overrides) ? call.connection_overrides : undefined;
  const picked = named ? { connection_overrides: named } : {};
  const theirs = sentText(ctx.userParts);
  const attached = filesFor(ctx, run);
  // Beside a connection, the user's last message may say nothing else.
  const message = written ?? (named ? undefined : theirs);
  const answer = saysSomething(call.answer) ? readQuestionReply(call.answer) : undefined;
  if (saysSomething(call.answer) && !answer) {
    return {
      refusal: {
        code: "invalid_argument",
        error: `\`answer\` is ${QUESTION_REPLY_FORMS}. A text holds ${ANSWER_TEXT_MAX_CHARS} characters at most.`,
        arguments: ["answer"],
      },
    };
  }
  const asked = run.status === "input_required" ? await ctx.organization.asked(run.id) : undefined;
  if (answer && !asked) {
    return {
      refusal: {
        code: "run_not_awaiting_answer",
        error: "The agent's last run asked no question: write `message` instead of `answer`.",
        arguments: ["answer"],
      },
    };
  }
  const reply = asked && replyTo(asked, attached, { answer, message });
  const { scope, name } = parseScopedName(run.packageId)!;
  const continuation = {
    ...(inline
      ? { kind: "inline" }
      : { kind: "agent", scope: `@${scope}`, name, version: run.versionRef }),
    previous_response_id: run.id,
  };
  // The call the model makes instead, but for what the run is given.
  const withStartRun = {
    start_run: { ...continuation, space_id: run.spaceId, answer_to: call.answer_to },
  };
  if (reply) {
    // A saved agent is read only when there are files to place.
    const takes =
      !inline && attached.length > 0
        ? await readAgentTakes(ctx, run, signal)
        : { message: readAgentMessage(inline?.manifest) };
    if ("refusal" in takes) return takes;
    const { files, filesNotSent } = placeFiles(attached, takes.message);
    return {
      args: {
        kind: "answer",
        previous_response_id: run.id,
        answer: reply,
        ...(files.length > 0 ? { message: messageOf(undefined, files) } : {}),
        ...picked,
      },
      at,
      answerTo: call.answer_to,
      filesNotSent,
      ...(inline ? { recompose: withStartRun } : {}),
    };
  }
  // Files sent alone are a message. A saved agent's version says below whether it takes them.
  const filesAlone =
    theirs === undefined &&
    attached.length > 0 &&
    (!inline || readAgentMessage(inline.manifest)?.attachments === true);
  if (message === undefined && !filesAlone) {
    if (asked) return { refusal: answerRequired(asked) };
    return {
      refusal: {
        code: "missing_argument",
        error: `${theirs === undefined ? "The user wrote no text in the message this turn answers" : "The user's last message may only name the connection"}: write \`message\`.`,
        arguments: ["message"],
      },
    };
  }
  if (inline) {
    const connectionOverrides = named
      ? { ...inline.connectionOverrides, ...named }
      : inline.connectionOverrides;
    const launch = inlineLaunch(
      ctx,
      { ...inline, connectionOverrides },
      { text: message, attached, answerTo: call.answer_to },
    );
    return {
      args: { ...continuation, ...launch },
      at,
      answerTo: call.answer_to,
      recompose: withStartRun,
    };
  }
  const takes = await readAgentTakes(ctx, run, signal);
  if ("refusal" in takes) return takes;
  if (!takes.message) {
    if (asked) return { refusal: answerRequired(asked) };
    return {
      refusal: {
        code: "agent_takes_no_message",
        error: `This agent takes no message: use ${START_RUN} with the arguments in \`start_run\` and the \`input\` the agent declares.`,
        ...withStartRun,
      },
    };
  }
  // An answer goes on with the parameters of the request it is about.
  const refusal = asked ? undefined : parametersRefusal(takes.input, withStartRun);
  if (refusal) return { refusal };
  const { files, filesNotSent } = placeFiles(attached, takes.message);
  // The user's own message goes whole or not at all.
  if (written === undefined && filesNotSent.length > 0) {
    return {
      refusal: {
        code: "attached_file_not_sent",
        error: `The agent's message takes a text only, and the user's comes with files: ${filesNotSent.map(({ file }) => `\`${file}\``).join(", ")}. Read them and write in \`message\` what the agent needs from them, or tell the user. An agent whose \`input\` takes files is given them by ${START_RUN}, with the arguments in \`start_run\`.`,
        ...withStartRun,
      },
    };
  }
  return {
    args: { ...continuation, message: messageOf(message, files), ...picked },
    at,
    answerTo: call.answer_to,
    filesNotSent,
  };
}

/** What a shown answer tells the model, which goes on when another call of its message was not. */
const SHOWN_ANSWER_NOTE = "The user has read this answer, as the agent wrote it.";

/** What an answer meant for the user and not shown tells the model, which else believes it was read. */
const UNSHOWN_ANSWER_NOTE = "The user has not read this answer: give it to them whole.";

/** What a continuation refused as composed tells the model, which wrote none of what was refused. */
const RECOMPOSE_NOTE = `To continue that run composed otherwise, use ${START_RUN} with the arguments in \`start_run\`, a \`manifest\` and a \`prompt\`, without what was refused.`;

/** What a question shown to the user tells the model: they answer the agent, not the assistant. */
const SHOWN_QUESTION_NOTE = `The user sees this question on the agent's card: do not ask it again and add nothing about it. What they reply on the card goes to the agent without you; an answer they write in a message is yours to send, with ${CONTINUE_RUN}.`;

/** The same, when the user must also be told what the call left out. */
const QUESTION_AND_MORE_NOTE = `${SHOWN_QUESTION_NOTE} Tell them only what \`files_not_sent\` or \`warnings\` says.`;

/** What a question that comes back to the model asks of it. */
export const OWN_QUESTION_NOTE = `The agent asks you, and the user does not see it: answer with the \`answer\` of ${CONTINUE_RUN} what you know, and ask the user for what only they know, with \`${ASK_USER_TOOL_NAME}\` when you have it.`;

/** `payload`, a run that ended on a question, with the chat's own way to answer it. */
export const withHowToAnswer = (payload: Payload, note: string): Payload => ({
  ...payload,
  question: { ...(payload.question as Payload), how_to_answer: note },
});

/**
 * Whether the platform refused a launch for what it is made of: a model, a connection picked, a
 * file, more of an integration than the conversation holds. A connection the user is shown a card for
 * is theirs to make, and the same call then goes. What is said of the run it goes on from
 * (`previous_run_…`, `run_already_answered`) is no matter of that.
 */
function refusedAsComposed({ status, body }: Payload): boolean {
  const { code, errors } = (body ?? {}) as { code?: string; errors?: { connect_url?: string }[] };
  return (
    (status === 403
      ? code?.startsWith("run_tree_") === true
      : [400, 404, 409].includes(Number(status)) && !/^(previous_)?run_/.test(code ?? "")) &&
    !errors?.some((item) => item.connect_url !== undefined)
  );
}

/** What the user reads of a run as it is, whether that ends the turn, and what the model is told. */
interface ToUser {
  text?: string;
  endsTurn?: true;
  note: string;
}

/**
 * Whether the user must be told no more than what the run gave: the agent got their message and every
 * file of it, and no integration was warned about. The warnings about the run itself are for the
 * agent's author.
 */
function saysItAll(payload: Payload): boolean {
  const warnings = (payload.warnings ?? []) as { code?: string }[];
  const aboutRun: readonly (string | undefined)[] = RUN_LAUNCH_WARNING_CODES;
  return (
    payload.files_not_sent === undefined && warnings.every(({ code }) => aboutRun.includes(code))
  );
}

/**
 * What the user reads of an answer meant for them: its `text` as it is, none when it goes back to
 * the model instead; `undefined` when the call meant the answer for the model, or the run gave none.
 * The one place that decides. Only a text the run succeeded in giving whole is shown (a payload that
 * was cut has no `result`), and never when the user must be told more ({@link saysItAll}).
 */
function answerToUser(answerTo: AnswerTo, payload: Payload): ToUser | undefined {
  if (answerTo !== "user" || payload.done !== true || payload.status !== "success")
    return undefined;
  const { message, ...data } = (payload.result ?? {}) as Payload;
  const onlyText = payload.truncated !== true && Object.keys(data).length === 0;
  if (onlyText && String(message ?? "").trim() === "") return undefined;
  return onlyText && saysItAll(payload) && typeof message === "string"
    ? { text: message, endsTurn: true, note: SHOWN_ANSWER_NOTE }
    : { note: UNSHOWN_ANSWER_NOTE };
}

/**
 * {@link answerToUser} of a run that ended on a question. Meant for the user, it is shown whatever
 * else they must be told, which alone the turn then goes on for: nobody else puts it as the agent did.
 */
function questionToUser(answerTo: AnswerTo, payload: Payload): ToUser | undefined {
  const questions = payload.status === "input_required" ? askedQuestions(payload.question) : [];
  if (questions.length === 0) return undefined;
  if (answerTo === "you") return { note: OWN_QUESTION_NOTE };
  const text = questions.map(({ question }) => question).join("\n");
  return saysItAll(payload)
    ? { text, endsTurn: true, note: SHOWN_QUESTION_NOTE }
    : { text, note: QUESTION_AND_MORE_NOTE };
}

/**
 * A run tool: `plan` settles the call, then the run is launched, waited for as long as asked and
 * the turn allows, and the payload the wait ended on returned. An answer the user reads as it is
 * asks the loop to end, which it does when every call of the message asks so. Meanwhile the
 * platform records the run in the turn's transcript (a `run_launched` step naming this call), and
 * a reader follows the run's own transcript.
 */
function runToolExtension(
  ctx: RunToolsContext,
  /** Named as the platform's server names its own: the model calls it under the platform's prefix. */
  tool: { name: string; description: string; parameters: Record<string, unknown> },
  plan: (args: Payload, signal: AbortSignal) => RunPlan | Promise<RunPlan>,
): ExtensionFactory {
  const scope = offerScopeOf(tool.name, {});
  const { organization, turnBudget } = ctx;
  const refused = (refusal: Payload) =>
    withTurnBudgetNote(toPiToolResult(refusal, scope), turnBudget);
  return (pi) => {
    pi.registerTool({
      name: platformToolName(tool.name),
      label: platformToolName(tool.name),
      description: tool.description,
      parameters: unsafeSchema<Record<string, unknown>>(tool.parameters),
      async execute(toolCallId: string, params: unknown, execSignal?: AbortSignal) {
        const signal = execSignal ?? ctx.signal;
        await untilAborted(organization.requireInFlight(turnBudget.runId), signal);
        const opening = ctx.opening?.toolCallId === toolCallId ? ctx.opening : undefined;
        const planned: RunPlan = opening
          ? { ...opening, answerTo: "user" }
          : await plan((params as Payload | null) ?? {}, signal);
        if ("refusal" in planned) return refused(planned.refusal);
        const { space, eligible } = planned.at;
        // Recorded before anything is launched.
        await organization.touch(space.id);
        let finalPayload: Payload = { error: `${tool.name} produced no result` };
        for await (const step of startRunStepsWithinTurnBudget(planned.args, {
          ...launchClient(ctx.access, { runId: turnBudget.runId, toolCallId }, space.id),
          ...(opening ? { launched: opening.launch } : {}),
          signal,
          // The chat holds the connect capability itself — the link goes to a
          // card, never to the model. See `RUN_CONNECT_OFFERS_HEADER` in
          // `@appstrate/core/start-run-client`.
          connectOffers: true,
          textAnswer: planned.answerTo === "user",
          ...(ctx.inlineRunModel ? { inlineRunModel: ctx.inlineRunModel } : {}),
          budget: {
            turnDeadlineAt: turnBudget.deadlineAt,
            ...(turnBudget.now ? { now: turnBudget.now } : {}),
          },
        })) {
          finalPayload = step.payload;
          if (step.isError) {
            // This tool launches over REST. Restrict its alternatives to the same tool and
            // record them before any tool result or history can reveal them.
            const projected = projectActiveInSpaces(step.payload.body, eligible);
            if (projected) {
              const unrecorded = await recordResultSpaces(organization, projected.ids);
              if (unrecorded) return refused(unrecorded);
              finalPayload = { ...step.payload, body: projected.body };
            }
          }
        }
        if (planned.filesNotSent?.length) {
          finalPayload = { ...finalPayload, files_not_sent: planned.filesNotSent };
        }
        const recompose = refusedAsComposed(finalPayload) ? planned.recompose : undefined;
        if (recompose) finalPayload = { ...finalPayload, ...recompose };
        // One way to answer is told, the chat's.
        const asked = questionToUser(planned.answerTo, finalPayload);
        if (asked) finalPayload = withHowToAnswer(finalPayload, asked.note);
        // The final step is the call's response, the budget note appended to its `content`.
        const { id, done } = finalPayload;
        const result = toPiToolResult(finalPayload, scope);
        // Read off the redacted payload: the text the reader is drawn.
        const read = result.details as Payload;
        const answer =
          answerToUser(planned.answerTo, read) ?? questionToUser(planned.answerTo, read);
        let nextStep: string | undefined;
        if (answer) nextStep = asked ? undefined : answer.note;
        else if (done === false) nextStep = START_RUN_CHAT_RESUME;
        else if (recompose) nextStep = RECOMPOSE_NOTE;
        return withTurnBudgetNote(
          {
            ...result,
            actedSpaceIds: [space.id],
            ...(done === true && typeof id === "string" && { endedRunId: id }),
            ...(answer?.text !== undefined && { shownAnswer: answer.text }),
            ...(answer?.endsTurn && { terminate: true }),
          },
          turnBudget,
          nextStep,
        );
      },
    });
  };
}

/** The platform's `start_run` as the chat declares it, beside its `continue_run`. */
function chatStartRunSchema(schema: RunToolSchema): Record<string, unknown> {
  return {
    ...schema,
    properties: {
      ...schema.properties,
      answer_to: ANSWER_TO_PARAMETER,
    },
    required: [...(schema.required ?? []), "answer_to"],
  };
}

/** The run tools of a turn, from the `start_run` the platform declares to the caller. */
export function runToolExtensions(
  startRun: { description?: string; inputSchema: unknown },
  ctx: RunToolsContext,
): ExtensionFactory[] {
  const schema = startRun.inputSchema as RunToolSchema;
  return [
    runToolExtension(
      ctx,
      {
        name: START_RUN_TOOL,
        description: startRun.description ?? "Launch an Appstrate run.",
        parameters: chatStartRunSchema(schema),
      },
      (args) => planStart(ctx, args),
    ),
    runToolExtension(
      ctx,
      {
        name: CONTINUE_RUN_TOOL,
        description:
          "Continue the last run of an agent of this conversation. Without `message`, the user's last message is sent to it word for word. " +
          `The files attached to that message go with it either way, and with an \`answer\`, unless you launched that run in this same turn: it has those you gave it, and ${START_RUN} gives it another. ` +
          "When their message answers two agents, call both at once, each with its part: `answer_to` is `user` for both, or `you` if the message also asks you something.",
        parameters: continueRunParameters(schema),
      },
      (args, signal) => planContinue(ctx, args as Parameters<typeof planContinue>[1], signal),
    ),
  ];
}
