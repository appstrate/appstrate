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
  START_RUN_CHAT_RESUME,
  type InlineRunModel,
  type StartRunArgumentCode,
} from "@appstrate/core/start-run-client";
import { RUN_LAUNCH_WARNING_CODES } from "@appstrate/core/integration";
import {
  defaultMcpSpaceId,
  projectActiveInSpaces,
  spaceIdRefusal,
} from "@appstrate/core/mcp-spaces";
import { encodePackageIdPath, parseScopedName } from "@appstrate/core/naming";
import { canComposeInline, canRunAgents } from "@appstrate/core/permissions";
import { unsafeSchema, type ExtensionFactory } from "@appstrate/runner-pi";
import { offerScopeOf } from "../connect-offer.ts";
import { withChatToolCall } from "../launch-origin.ts";
import { sentText } from "../message-text.ts";
import { startRunStepsWithinTurnBudget } from "../run-budget.ts";
import type { AgentRun } from "../run-reconcile.ts";
import type { UserEntryBody } from "../user-entry.ts";
import {
  otherRequiredFields,
  placeFiles,
  type AgentInput,
  type FileNotSent,
} from "./agent-input.ts";
import { toPiToolResult, withTurnBudgetNote, type PiTurnBudget } from "./tool-result.ts";
import { recordResultSpaces, type TurnSpaces } from "./turn-spaces.ts";

export const START_RUN_TOOL = "start_run";
const CONTINUE_RUN_TOOL = "continue_run";

interface RunToolsContext {
  origin: string;
  /** Auth + org headers; the space rides in `X-Space-Id`, set per call. */
  headers: Record<string, string>;
  organization: TurnSpaces;
  /** The parts of the message the turn answers; empty when it answers none. */
  userParts: UserEntryBody["parts"];
  /** Transport of every request made here: `BuildPlatformMcpToolsOptions.fetch`. */
  fetch: typeof fetch;
  signal: AbortSignal;
  turnBudget: PiTurnBudget;
  inlineRunModel?: InlineRunModel;
}

type Payload = Record<string, unknown>;
type TurnSpace = TurnSpaces["spaces"][number];

/** Where a run is launched, and every space the same call could name instead. */
interface LaunchSpace {
  space: TurnSpace;
  eligible: () => readonly TurnSpace[];
}

const ANSWER_TO_VALUES = ["user", "you"] as const;
type AnswerTo = (typeof ANSWER_TO_VALUES)[number];

/**
 * What a call launches, by the arguments of `start_run`, who its answer is for (an inline run has
 * none to say) and the files of the user's message it goes without, or why it launches nothing.
 */
type RunPlan =
  | { refusal: Payload }
  | { args: Payload; at: LaunchSpace; answerTo?: AnswerTo; filesNotSent?: FileNotSent[] };

const ANSWER_TO_DESCRIPTION =
  "`user`: the user reads the agent's answer as it is and your turn ends there: you can write " +
  "nothing more, and a question of theirs that you gave to no agent stays unanswered. It suits " +
  "several agents called together too, and what must be explained (a failed run, a missing " +
  "connection, a file the agent was not given) comes back to you all the same. `you`: the answer " +
  "comes back to you and you go on. Never choose it only to present the answer: choose it when the " +
  "user's message also asks you something, when another agent needs this answer, or when you are " +
  "trying the agent yourself.";

/** `previous_response_id` in the chat, where following up on a run is `continue_run`'s to do. */
const PREVIOUS_RUN_DESCRIPTION =
  "kind:agent ONLY. The `id` of a finished run of the same agent to continue, when `continue_run` " +
  "cannot: its refusal gives the `id`, or the run is not of this conversation. The new run knows " +
  "that run's whole exchange, and the files of the earlier runs come back by themselves, so " +
  "`input` says only what is new.";

const CONTINUE_RUN_PARAMETERS = {
  type: "object",
  properties: {
    agent: {
      type: "string",
      description: "The agent to continue, by its name without the scope.",
    },
    message: {
      type: "string",
      description:
        "The text to send in place of the user's message, when the agent must receive something " +
        "else: part of it is for you or for another agent, or you are the one talking to the agent.",
    },
    answer_to: { type: "string", enum: ANSWER_TO_VALUES, description: ANSWER_TO_DESCRIPTION },
  },
  required: ["agent", "answer_to"],
  additionalProperties: false,
};

/** The refusal of arguments, in the shape the shared launch gives its own. */
function argumentRefusal(
  code: StartRunArgumentCode,
  error: string,
  args: readonly string[],
  accepted?: readonly string[],
): Payload {
  return { code, error, arguments: args, ...(accepted ? { accepted } : {}) };
}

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

/** `space_id` and `answer_to` are the chat's own: the shared launch refuses what it does not declare. */
function planStart(
  { organization }: RunToolsContext,
  { space_id: explicit, answer_to: answerTo, ...args }: Payload,
): RunPlan {
  const inline = args.kind === "inline";
  if (args.kind === "agent" && answerTo === undefined) {
    return {
      refusal: argumentRefusal(
        "missing_argument",
        '`answer_to` is required for `kind: "agent"`: say who the agent\'s answer is for, `user` or `you`.',
        ["answer_to"],
        ANSWER_TO_VALUES,
      ),
    };
  }
  if (inline && answerTo !== undefined) {
    return {
      refusal: argumentRefusal(
        "invalid_argument",
        '`answer_to` is not accepted for `kind: "inline"`: the result of an inline run always comes back to you. Leave it out.',
        ["answer_to"],
      ),
    };
  }
  const spaceId =
    explicit !== undefined
      ? explicit
      : defaultMcpSpaceId(organization.spaces, organization.originSpaceId, inline);
  const at = launchSpace(organization, spaceId, inline);
  return "refusal" in at ? at : { args, at, answerTo: answerTo as AnswerTo | undefined };
}

/**
 * The input the agent of `run` declares on the version the run ran, as the space of the run sets
 * it; a version the caller cannot read is refused as the platform says it.
 */
async function readAgentInput(
  ctx: RunToolsContext,
  run: AgentRun,
  signal: AbortSignal,
): Promise<{ input: AgentInput } | { refusal: Payload }> {
  const path = `/api/packages/agents/${encodePackageIdPath(run.packageId)}?version=${encodeURIComponent(run.versionRef)}`;
  const response = await ctx.fetch(new URL(path, ctx.origin).toString(), {
    headers: { ...ctx.headers, "x-space-id": run.spaceId },
    signal,
  });
  if (!response.ok) {
    return {
      refusal: { status: response.status, body: await response.json().catch(() => null) },
    };
  }
  return (await response.json()) as { input: AgentInput };
}

/** The refusal of an agent that takes more or other than a text. */
function inputRefusal(input: AgentInput, withStartRun: Payload): Payload | undefined {
  if (!Object.hasOwn(input.schema.properties ?? {}, "message")) {
    return {
      code: "agent_has_no_message_input",
      error:
        "This agent takes no `message`: use `start_run` with the arguments in `start_run` and the `input` the agent declares.",
      ...withStartRun,
    };
  }
  const required = otherRequiredFields(input);
  if (required.length === 0) return undefined;
  return {
    code: "agent_requires_other_input",
    error: `This agent requires more than a \`message\` (${required.map((field) => `\`${field}\``).join(", ")}): use \`start_run\` with the arguments in \`start_run\` and an \`input\` holding them all.`,
    ...withStartRun,
  };
}

async function planContinue(
  ctx: RunToolsContext,
  call: { agent: string; message?: string; answer_to: AnswerTo },
  signal: AbortSignal,
): Promise<RunPlan> {
  const { agent } = call;
  const lastRuns = await ctx.organization.lastRuns(agent);
  const [run] = lastRuns;
  if (!run) {
    return {
      refusal: {
        code: "no_run_to_continue",
        error: `No run of an agent named \`${agent}\` in this conversation: use \`start_run\`.`,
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
  const at = launchSpace(ctx.organization, run.spaceId, false);
  if ("refusal" in at) return at;
  if (!isStartRunTerminalStatus(run.status)) {
    return {
      refusal: {
        code: "previous_run_not_finished",
        error: `The agent is still working: its last run (\`${run.id}\`) can be continued once it has ended, and a new turn of this conversation then brings you its result.`,
      },
    };
  }

  const { scope, name } = parseScopedName(run.packageId)!;
  const continuation = {
    kind: "agent",
    scope: `@${scope}`,
    name,
    version: run.versionRef,
    previous_response_id: run.id,
  };
  // The call the model makes instead, but for its `input`.
  const withStartRun = {
    start_run: { ...continuation, space_id: run.spaceId, answer_to: call.answer_to },
  };
  // Models fill an optional text they have nothing for with an empty one.
  const written = call.message?.trim() ? call.message : undefined;
  const message = written ?? sentText(ctx.userParts);
  if (message === undefined) {
    return {
      refusal: argumentRefusal(
        "missing_argument",
        "The user wrote no text in the message this turn answers: write `message`.",
        ["message"],
      ),
    };
  }
  const read = await readAgentInput(ctx, run, signal);
  if ("refusal" in read) return read;
  const refusal = inputRefusal(read.input, withStartRun);
  if (refusal) return { refusal };
  const { values, notSent } = placeFiles(
    read.input,
    ctx.userParts.filter((part) => part.type === "file"),
  );
  // The user's own message goes whole or not at all.
  if (written === undefined && notSent.length > 0) {
    const reasons = notSent.map(({ file, reason }) => `\`${file}\`: ${reason}`).join("; ");
    return {
      refusal: {
        code: "attached_file_not_sent",
        error: `The agent cannot be given every file of the user's message. ${reasons}. Read what it cannot be given and write in \`message\` what the agent needs from it, or tell the user. An agent with several file fields is given its files by \`start_run\`, with the arguments in \`start_run\` and an \`input\`.`,
        ...withStartRun,
      },
    };
  }
  return {
    args: { ...continuation, input: { ...values, message } },
    at,
    answerTo: call.answer_to,
    filesNotSent: notSent,
  };
}

/** What a shown answer tells the model, which goes on when another call of its message was not. */
const SHOWN_ANSWER_NOTE = "The user has read this answer, as the agent wrote it.";

/** What an answer meant for the user and not shown tells the model, which else believes it was read. */
const UNSHOWN_ANSWER_NOTE = "The user has not read this answer: give it to them whole.";

/** Whether a run succeeded and answered something, to a call that meant its answer for the user. */
function answersUser(answerTo: AnswerTo | undefined, payload: Payload): boolean {
  if (answerTo !== "user" || payload.done !== true || payload.status !== "success") return false;
  const { message, ...data } = (payload.result ?? {}) as Payload;
  // A payload that was cut has the head of its answer in place of its `result`.
  return (
    payload.truncated === true ||
    Object.keys(data).length > 0 ||
    String(message ?? "").trim() !== ""
  );
}

/**
 * The agent's answer when the user reads it as it is, `undefined` when it goes back to the model:
 * the one place that decides. Only a text the run succeeded in giving whole is shown (a payload that
 * was cut has no `result`), and never when the user must be told more: a file of their message the
 * agent was not given, or a warning about an integration. The warnings about the run itself are for
 * the agent's author.
 */
function answerShown(answerTo: AnswerTo | undefined, payload: Payload): string | undefined {
  if (!answersUser(answerTo, payload)) return undefined;
  if (payload.files_not_sent !== undefined) return undefined;
  const warnings = (payload.warnings ?? []) as { code?: string }[];
  const aboutRun: readonly (string | undefined)[] = RUN_LAUNCH_WARNING_CODES;
  if (!warnings.every(({ code }) => aboutRun.includes(code))) return undefined;
  const { message, ...data } = (payload.result ?? {}) as Payload;
  return typeof message === "string" && Object.keys(data).length === 0 ? message : undefined;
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
  tool: { name: string; description: string; parameters: Record<string, unknown> },
  plan: (args: Payload, signal: AbortSignal) => RunPlan | Promise<RunPlan>,
): ExtensionFactory {
  const scope = offerScopeOf(tool.name, {});
  const { organization, turnBudget } = ctx;
  const refused = (refusal: Payload) =>
    withTurnBudgetNote(toPiToolResult(refusal, scope), turnBudget);
  return (pi) => {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: unsafeSchema<Record<string, unknown>>(tool.parameters),
      async execute(toolCallId: string, params: unknown, execSignal?: AbortSignal) {
        const signal = execSignal ?? ctx.signal;
        const planned = await plan((params as Payload | null) ?? {}, signal);
        if ("refusal" in planned) return refused(planned.refusal);
        const { space, eligible } = planned.at;
        // Recorded before anything is launched.
        await organization.touch(space.id);
        let finalPayload: Payload = { error: `${tool.name} produced no result` };
        for await (const step of startRunStepsWithinTurnBudget(planned.args, {
          origin: ctx.origin,
          headers: { ...ctx.headers, "x-space-id": space.id },
          // The launch records this call as the run's origin.
          fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
            withChatToolCall(turnBudget.turn, toolCallId, () =>
              ctx.fetch(input, init),
            )) as typeof fetch,
          signal,
          // The chat holds the connect capability itself — the link goes to a
          // card, never to the model. See `RUN_CONNECT_OFFERS_HEADER` in
          // `@appstrate/core/start-run-client`.
          connectOffers: true,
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
        // The final step is the call's response, the budget note appended to its `content`.
        const { id, done } = finalPayload;
        const result = toPiToolResult(finalPayload, scope);
        // Read off the redacted payload: the text the reader is drawn.
        const shownAnswer = answerShown(planned.answerTo, result.details as Payload);
        let nextStep: string | undefined;
        if (shownAnswer !== undefined) nextStep = SHOWN_ANSWER_NOTE;
        else if (answersUser(planned.answerTo, finalPayload)) nextStep = UNSHOWN_ANSWER_NOTE;
        else if (done === false) nextStep = START_RUN_CHAT_RESUME;
        return withTurnBudgetNote(
          {
            ...result,
            actedSpaceIds: [space.id],
            ...(done === true && typeof id === "string" && { endedRunId: id }),
            ...(shownAnswer !== undefined && { shownAnswer, terminate: true }),
          },
          turnBudget,
          nextStep,
        );
      },
    });
  };
}

/** The platform's `start_run` as the chat declares it, beside its `continue_run`. */
function chatStartRunSchema(schema: {
  properties?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    ...schema,
    properties: {
      ...schema.properties,
      previous_response_id: { type: "string", description: PREVIOUS_RUN_DESCRIPTION },
      answer_to: {
        type: "string",
        enum: ANSWER_TO_VALUES,
        description: `Required for \`kind: "agent"\`, not accepted for \`kind: "inline"\`. ${ANSWER_TO_DESCRIPTION}`,
      },
    },
  };
}

/** The run tools of a turn, from the `start_run` the platform declares to the caller. */
export function runToolExtensions(
  startRun: { description?: string; inputSchema: unknown },
  ctx: RunToolsContext,
): ExtensionFactory[] {
  return [
    runToolExtension(
      ctx,
      {
        name: START_RUN_TOOL,
        description: startRun.description ?? "Launch an Appstrate run.",
        parameters: chatStartRunSchema(
          startRun.inputSchema as { properties?: Record<string, unknown> },
        ),
      },
      (args) => planStart(ctx, args),
    ),
    runToolExtension(
      ctx,
      {
        name: CONTINUE_RUN_TOOL,
        description:
          "Continue the last run of an agent of this conversation. Without `message`, the user's last message is sent to it word for word. " +
          "The files attached to that message go with it either way. " +
          "When their message answers two agents, call both at once, each with its part: `answer_to` is `user` for both, or `you` if the message also asks you something.",
        parameters: CONTINUE_RUN_PARAMETERS,
      },
      (args, signal) => planContinue(ctx, args as Parameters<typeof planContinue>[1], signal),
    ),
  ];
}
