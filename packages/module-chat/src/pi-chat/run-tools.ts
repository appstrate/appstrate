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
import type { AgentRun, InlineComposition } from "../run-reconcile.ts";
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
 * What a call launches, by the arguments of `start_run`, who its answer is for and the files of the
 * user's message it goes without, or why it launches nothing. `recompose` is what a launch refused as
 * composed gives the model to go on from the same run with a `start_run` of its own.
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

/** `previous_response_id` in the chat, where following up on a run is `continue_run`'s to do. */
const PREVIOUS_RUN_DESCRIPTION =
  "The `id` of a finished run to continue, when `continue_run` cannot: its refusal gives the `id`, " +
  "the run is not of this conversation, or an inline run needs another `manifest`. A saved agent " +
  "continues its own runs, an inline run other inline runs. The new run knows that run's whole " +
  "exchange, and the files of the earlier runs come back by themselves, so `input`, or an inline " +
  "run's `prompt`, says only what is new.";

const CONTINUE_RUN_PARAMETERS = {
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
    answer_to: ANSWER_TO_PARAMETER,
  },
  required: ["agent", "answer_to"],
  additionalProperties: false,
};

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
  const spaceId =
    explicit !== undefined
      ? explicit
      : defaultMcpSpaceId(organization.spaces, organization.originSpaceId, inline);
  const at = launchSpace(organization, spaceId, inline);
  return "refusal" in at ? at : { args, at, answerTo: answerTo as AnswerTo };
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

/**
 * The launch of an inline run that goes on from another: composed as that one was, `prompt` being
 * what the message says and its files read beside it. What it took as input the exchange holds. An
 * answer the user reads as it is is a text: no `output` schema then.
 */
function inlineLaunch(
  { inlineRunModel, userParts }: RunToolsContext,
  { manifest: composed, modelId, generation, connectionOverrides }: InlineComposition,
  { prompt, answerTo }: { prompt: string; answerTo: AnswerTo },
): Payload {
  const dropped = answerTo === "user" ? ["input", "output"] : ["input"];
  const files = userParts.flatMap((part) => (part.type === "file" ? [part.uri] : []));
  const level = generation?.reasoning_level;
  return {
    manifest: Object.fromEntries(
      Object.entries(composed).filter(([field]) => !dropped.includes(field)),
    ),
    prompt,
    ...(files.length > 0 ? { context_files: files } : {}),
    ...(connectionOverrides ? { connection_overrides: connectionOverrides } : {}),
    // The model the user chose for inline runs is the launch's to write.
    ...(!inlineRunModel && modelId ? { modelId } : {}),
    ...(!inlineRunModel && level ? { reasoning_level: level } : {}),
  };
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
        error:
          "What this inline run was and did is no longer kept: use `start_run` for another, whose `prompt` holds what it needs from the first.",
      },
    };
  }

  // Models fill an optional text they have nothing for with an empty one.
  const written = call.message?.trim() ? call.message : undefined;
  const message = written ?? sentText(ctx.userParts);
  if (message === undefined) {
    return {
      refusal: {
        code: "missing_argument",
        error: "The user wrote no text in the message this turn answers: write `message`.",
        arguments: ["message"],
      },
    };
  }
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
  if (inline) {
    const launch = inlineLaunch(ctx, inline, { prompt: message, answerTo: call.answer_to });
    return {
      args: { ...continuation, ...launch },
      at,
      answerTo: call.answer_to,
      recompose: withStartRun,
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

/** What a continuation refused as composed tells the model, which wrote none of what was refused. */
const RECOMPOSE_NOTE =
  "To continue that run composed otherwise, use `start_run` with the arguments in `start_run`, a `manifest` and a `prompt`, without what was refused.";

/**
 * Whether the platform refused a launch for what it is made of: a model, a connection picked, a
 * file. A connection the user is shown a card for is theirs to make, and the same call then goes.
 */
function refusedAsComposed({ status, body }: Payload): boolean {
  const { code, errors } = (body ?? {}) as { code?: string; errors?: { connect_url?: string }[] };
  return (
    [400, 404, 409].includes(Number(status)) &&
    !code?.startsWith("previous_run_") &&
    !errors?.some((item) => item.connect_url !== undefined)
  );
}

/**
 * What the user reads of an answer meant for them: its `text` as it is, none when it goes back to
 * the model instead; `undefined` when the call meant the answer for the model, or the run gave none.
 * The one place that decides. Only a text the run succeeded in giving whole is shown (a payload that
 * was cut has no `result`), and never when the user must be told more: a file of their message the
 * agent was not given, or a warning about an integration. The warnings about the run itself are for
 * the agent's author.
 */
function answerToUser(answerTo: AnswerTo, payload: Payload): { text?: string } | undefined {
  if (answerTo !== "user" || payload.done !== true || payload.status !== "success")
    return undefined;
  const { message, ...data } = (payload.result ?? {}) as Payload;
  const onlyText = payload.truncated !== true && Object.keys(data).length === 0;
  if (onlyText && String(message ?? "").trim() === "") return undefined;
  const warnings = (payload.warnings ?? []) as { code?: string }[];
  const aboutRun: readonly (string | undefined)[] = RUN_LAUNCH_WARNING_CODES;
  const saysItAll =
    payload.files_not_sent === undefined && warnings.every(({ code }) => aboutRun.includes(code));
  return onlyText && saysItAll && typeof message === "string" ? { text: message } : {};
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
        // The final step is the call's response, the budget note appended to its `content`.
        const { id, done } = finalPayload;
        const result = toPiToolResult(finalPayload, scope);
        // Read off the redacted payload: the text the reader is drawn.
        const answer = answerToUser(planned.answerTo, result.details as Payload);
        const shownAnswer = answer?.text;
        let nextStep: string | undefined;
        if (answer) nextStep = shownAnswer === undefined ? UNSHOWN_ANSWER_NOTE : SHOWN_ANSWER_NOTE;
        else if (done === false) nextStep = START_RUN_CHAT_RESUME;
        else if (recompose) nextStep = RECOMPOSE_NOTE;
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
  required?: string[];
}): Record<string, unknown> {
  return {
    ...schema,
    properties: {
      ...schema.properties,
      previous_response_id: { type: "string", description: PREVIOUS_RUN_DESCRIPTION },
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
  return [
    runToolExtension(
      ctx,
      {
        name: START_RUN_TOOL,
        description: startRun.description ?? "Launch an Appstrate run.",
        parameters: chatStartRunSchema(
          startRun.inputSchema as Parameters<typeof chatStartRunSchema>[0],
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
