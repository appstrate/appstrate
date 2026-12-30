// SPDX-License-Identifier: Apache-2.0

/**
 * What a model is told of `start_run`, whoever serves it: the MCP server to its clients and to the
 * chat (`modules/mcp/tools.ts`), and a run's own platform tools (`run-tools-mcp.ts`). One table of
 * arguments; what differs from one caller to the next is an option of {@link startRunTool}. Every
 * caller shapes the call with `shapeStartRun` and answers with `projectStartRunPayload`
 * (`@appstrate/core/start-run-client`).
 */

import { z } from "zod";
import type { Tool } from "@appstrate/mcp-transport";
import { CONTEXT_FREE_FILENAMES_PHRASE } from "@appstrate/afps-runtime/bundle";
import { MAX_CONNECTIONS_PER_INTEGRATION } from "@appstrate/core/integration";
import {
  DEFAULT_MODEL_REASONING_LEVEL,
  MODEL_REASONING_LEVELS,
} from "@appstrate/core/model-generation";
import { QUESTION_REPLY_FORMS, questionReplyShape } from "@appstrate/core/question";
import {
  CHILD_RUN_CALL,
  continueRunRule,
  INLINE_MANIFEST_RULE,
  START_RUN_CHAT_RESUME,
  START_RUN_MAX_MS,
  START_RUN_RESUME_INSTRUCTION,
  type StartRunArgument,
} from "@appstrate/core/start-run-client";
import { START_RUN_WARNINGS_PHRASE } from "../lib/launch-warnings-text.ts";
import { connectionIdSetJsonSchema } from "../openapi/paths/integrations.ts";
import { RUN_TREE_MAX_LIVING_DESCENDANTS } from "./state/runs.ts";

/**
 * Wait budget, in seconds and launch included, of an MCP client's call without `wait`: 10 s under
 * the 60 s per-call timeout that is the shortest one MCP clients commonly apply, whether or not they
 * send a progress token.
 */
export const START_RUN_DEFAULT_WAIT_SECONDS = 50;
/** Ceiling of the MCP server's `wait`, in seconds: the fallback wait ceiling of `start_run`. */
export const START_RUN_MAX_WAIT_SECONDS = START_RUN_MAX_MS / 1000;

export type StartRunToolOptions =
  | {
      /** Who reads the result: a client that polls, or the chat, whose turn the run's end resumes. */
      audience: "client" | "chat";
      /** Whether the caller may compose an inline run: what only one takes is else left unsaid. */
      inline: boolean;
      /** The result says which space the run ran in: the connection reaches several. */
      namesSpace: boolean;
    }
  | {
      /** A run launching its children, in its tree. */
      audience: "run";
      /** Its children may run in another space than its own, which `space_id` names. */
      namedSpaces: boolean;
    };

type ServerOptions = Extract<StartRunToolOptions, { inline: boolean }>;
type RunOptions = Extract<StartRunToolOptions, { audience: "run" }>;
type InlineArgument = "manifest" | "prompt" | "context_files";

const { $schema: _dialect, ...replySchema } = z.toJSONSchema(questionReplyShape);

/** The shape of each argument, the same for every caller. */
const ARGUMENT_TYPES: Record<StartRunArgument, Record<string, unknown>> = {
  kind: { type: "string", enum: ["agent", "inline", "answer"] },
  scope: { type: "string" },
  name: { type: "string" },
  version: { type: "string" },
  message: {
    type: "object",
    properties: {
      text: { type: "string" },
      files: {
        type: "array",
        items: { type: "string" },
        description:
          "For an agent that takes attachments: `appfile://` and `upload://` URIs, verbatim",
      },
    },
  },
  input: { type: "object", additionalProperties: true },
  previous_response_id: { type: "string" },
  manifest: { type: "object", additionalProperties: true },
  prompt: { type: "string" },
  context_files: { type: "array", items: { type: "string" } },
  connection_overrides: { type: "object", additionalProperties: connectionIdSetJsonSchema },
  modelId: { type: "string" },
  reasoning_level: { type: "string", enum: [...MODEL_REASONING_LEVELS] },
  answer: { anyOf: [replySchema, { type: "string" }] },
};

/** `message`, as every caller is told. */
const MESSAGE_ARGUMENT =
  "What you say to an agent that takes a message: a `text`, `files` or both. Beside " +
  "`previous_response_id` it answers a run that asked, which `input` alone never does.";

/** `answer`, and what `previous_response_id` names beside it, as every caller is told. */
const ANSWER_ARGUMENT = `REQUIRED for kind:answer: ${QUESTION_REPLY_FORMS}`;
const ASKED_RUN = " For kind:answer, the run that asked.";

/** What a caller is told of an argument: its description, or the schema keys it sets itself. */
type ArgumentText = string | Record<string, unknown>;

function argumentProperties(
  told: Record<string, ArgumentText>,
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(told).map(([name, own]) => [
      name,
      {
        ...ARGUMENT_TYPES[name as StartRunArgument],
        ...(typeof own === "string" ? { description: own } : own),
      },
    ]),
  );
}

function serverDescription({ audience, inline, namesSpace }: ServerOptions): string {
  const chat = audience === "chat";
  return (
    "Launch a run: starts " +
    (inline
      ? 'an agent run (`kind:"agent"`, by `scope`/`name`) or an inline run (`kind:"inline"`, ' +
        "by `manifest`+`prompt`)"
      : 'a run of an existing agent (`kind:"agent"`, by `scope`/`name`)') +
    ', or the run that answers one that asked (`kind:"answer"`, by `previous_response_id`+`answer`)' +
    ", then waits for it within this call (" +
    (chat ? "as long as your turn allows" : `${START_RUN_DEFAULT_WAIT_SECONDS} s`) +
    " unless `wait` says otherwise; `wait: 0` returns right after the launch, for long or " +
    "parallel work)" +
    " and returns " +
    "`{ id, packageId, status, done:true, result?, question?, error?, warnings, files?" +
    (namesSpace ? ", space" : "") +
    " }` when the run reaches a terminal status; `result` is the run's `{ output }` or, when it " +
    "gave none, `{ message }`, its last message; `question` is what a run that ended " +
    "`input_required` asks, no failure, and how to answer; `error` is the run's own failure" +
    (namesSpace ? " and `space` the space it ran in" : "") +
    `. ${START_RUN_WARNINGS_PHRASE}. If its wait ends first, it ` +
    `returns \`done:false\` with the run \`id\`. ${chat ? START_RUN_CHAT_RESUME : START_RUN_RESUME_INSTRUCTION} ` +
    "After `done:true`, do NOT call `getRun` to wait; the run is over. " +
    "File deliverables: every file the run publishes, with its `publish_file` tool or, with a " +
    "workspace, by writing it under `outputs/`, is returned here as a `resource_link`" +
    (inline
      ? " — when the " +
        "goal is a downloadable file (report, CSV, image…), instruct the run's `prompt` to publish " +
        "it with a descriptive, task-specific filename that remains understandable " +
        `outside this run; never use context-free names such as ${CONTEXT_FREE_FILENAMES_PHRASE}. ` +
        "For several files or an executable package, instruct the run to build a `.zip` or `.afps` " +
        "archive with its normal shell tools, then publish that single archive with " +
        "`publish_file`. "
      : ". ") +
    "Content merely returned in the output payload never becomes a file." +
    (inline
      ? " Chaining runs (kind:inline): feed earlier runs' deliverables to a later one by passing " +
        "their `appfile://` URIs in `context_files` — never by copying their content into " +
        "`prompt`. " +
        "Prefer an existing agent over an inline manifest when one matches the intent."
      : "")
  );
}

/** `previous_response_id` in the chat, where following up on a run is `continue_run`'s to do. */
const CHAT_PREVIOUS_RUN =
  "The `id` of a finished run to continue, when `continue_run` cannot: its refusal gives the `id`, " +
  "the run is not of this conversation, or an inline run needs another `manifest`. A saved agent " +
  "continues its own runs, an inline run other inline runs. The new run knows that run's whole " +
  "exchange, and the files of the earlier runs come back by themselves, so `message`, `input` " +
  "or an inline run's `prompt` says only what is new.";

/** What only an inline run takes, as the MCP server tells it. */
const INLINE_ARGUMENTS: Record<InlineArgument, ArgumentText> = {
  manifest: {
    description:
      `REQUIRED for kind:inline. ${INLINE_MANIFEST_RULE} Do NOT put the prompt inside the manifest — it goes in the ` +
      "separate top-level `prompt` argument.",
    properties: {
      display_name: {
        type: "string",
        description:
          "Concise human title, in the user's language, of the exact action or outcome of THIS " +
          'run (for example "Analyse des 3 derniers e-mails"): the run card, run lists and run ' +
          "page show it. Never an id or a generic name such as `one-shot` or `task`. When " +
          "`name` is omitted the platform derives @inline/<slug> from it.",
      },
      name: {
        type: "string",
        description:
          "Optional exact canonical @scope/name override. Usually omit and provide " +
          "display_name.",
      },
      dependencies: {
        type: "object",
        description:
          "Exact AFPS dependencies override. `integrations` maps each `@scope/name` to a version " +
          "range: one your instructions already show, as it stands, else `version` from `get_me` " +
          "(`integration_package_id`, `version`).",
        additionalProperties: true,
      },
      integrations_configuration: {
        type: "object",
        description:
          "Exact AFPS integration configuration override. Per integration, `tools` lists the " +
          "exact tool names the task needs and no more (`api_call` covers most third-party REST " +
          "calls; omit it only to take the integration's whole `default_tools`; `getIntegration` " +
          "returns `default_tools` and the full `tool_catalog`). A declared integration is " +
          "optional unless `required: true`.",
        additionalProperties: true,
      },
      output: {
        type: "object",
        description: "Exact AFPS output contract override, including a deterministic JSON schema.",
        additionalProperties: true,
      },
    },
  },
  prompt:
    "REQUIRED for kind:inline. The inline run's system prompt, as a top-level argument " +
    "alongside `manifest` (never nested inside it). Tell the run to call the `log` tool " +
    "to report each meaningful step whenever it is selected — the chat shows only those " +
    "lines, live.",
  context_files:
    "kind:inline ONLY. `appfile://` URIs only (an `upload://` one goes in `message.files` or " +
    "a declared file field of `input`) — typically straight from a previous run's " +
    "`files` result — mounted read-only into this run's `files/` directory and " +
    "listed in its prompt. This is how you chain runs: to give a run the output of " +
    "earlier runs, pass their `appfile://` URIs here VERBATIM. Never copy a previous " +
    "run's content into `prompt`: re-typing it costs tokens twice, and every URL, figure " +
    "and date you retype is one you can get wrong — the file itself cannot be. No " +
    "manifest change is needed; the platform declares the input field for you. Naming a " +
    "URI in `prompt` mounts nothing: a prompt naming a file the input does not mount is " +
    "refused (400). For " +
    "kind:agent this argument is rejected — a published agent's input schema is a " +
    "versioned contract, so pass the URI in `message.files` or one of its declared file fields.",
};

function serverArguments({
  audience,
  inline,
}: ServerOptions): Record<Exclude<StartRunArgument, InlineArgument> | "wait", ArgumentText> {
  const chat = audience === "chat";
  return {
    kind: {
      enum: inline ? ["agent", "inline", "answer"] : ["agent", "answer"],
      description:
        "`agent` runs a published/draft agent by scope+name" +
        (inline ? "; `inline` runs a manifest" : "") +
        "; `answer` answers a run that ended `input_required`.",
    },
    scope: "REQUIRED for kind:agent. Agent scope, keep the leading `@`.",
    name: "REQUIRED for kind:agent. Agent name.",
    version:
      "Agent version selector (kind:agent). Omit to run the latest PUBLISHED version — " +
      "404 `no_published_version` when the agent has none. `draft` runs the author's " +
      "working copy and is reserved to callers who may write the agent " +
      "(403 `draft_not_writable` otherwise).",
    message:
      `${MESSAGE_ARGUMENT} \`describe\` says which agent takes one, as \`message\`.` +
      (inline
        ? " An inline run is told its task in `prompt`, and takes one only when `manifest` declares it."
        : ""),
    input:
      "The run's parameters, validated against the agent's input schema" +
      (inline ? " (either kind — for kind:inline, against `manifest.input.schema`)" : "") +
      ". File fields (typed `format: uri` " +
      "with a `contentMediaType`) accept `appfile://` and `upload://` URIs directly — " +
      "pass an attached file's `appfile://` URI verbatim and the file is streamed " +
      "into the run's workspace.",
    previous_response_id: (chat ? CHAT_PREVIOUS_RUN : continueRunRule(inline)) + ASKED_RUN,
    answer: ANSWER_ARGUMENT,
    ...(inline ? INLINE_ARGUMENTS : {}),
    wait: {
      type: "integer",
      minimum: 0,
      description:
        "Seconds this call waits for the run to end, launch included: " +
        (chat
          ? "as long as your turn allows when omitted, and never longer; `0` returns right " +
            "after the launch. Leave it out when you need the result to go on. "
          : `${START_RUN_DEFAULT_WAIT_SECONDS} when omitted, at most ` +
            `${START_RUN_MAX_WAIT_SECONDS} (a larger value is clamped to it); \`0\` returns ` +
            "right after the launch. Set it only when you know your client keeps a tool call " +
            "open longer than the default. ") +
        "When the wait ends first, the call returns `done:false` and the run goes on.",
    },
    connection_overrides:
      "Which connections to use per integration" +
      (inline ? " (either kind)" : "") +
      " — set it when the request names a connection, resolving its id from `get_me`'s " +
      "`connections` before launching" +
      ': `{ "@scope/integration": ' +
      `["<connection_id>", ...] }\`, 0 to ${MAX_CONNECTIONS_PER_INTEGRATION} connection ids per ` +
      "integration — always an ARRAY, even for a single one (a bare string is a 400). " +
      "`[]` runs without that integration — only for one the agent does not mark " +
      "`required` (`required_integration_unbound` otherwise, unless an admin imposes a set, " +
      "where `[]` adds nothing). Connections an admin imposes on an integration stay " +
      "bound whatever is passed: here the map only adds to them, and a connection outside " +
      "an imposed set that allows no additions is a `409 override_outranked`. " +
      "Naming several binds them all: the run's tools then take a " +
      "required `connection` argument carrying the connection's label. This is also the " +
      "retry path for a `409 must_choose_connection` launch error — that error lists the " +
      "integration and its `candidate_connections`, each with a `label`, an " +
      "`account_id`, `owned_by_actor`, `needs_reconnection`, `scopes_granted`, " +
      "`missing_scopes`, `extra_scopes` and `refused_broader`; pick the candidates the task needs — " +
      "never one with `needs_reconnection: true`, `refused_broader: true` or a non-empty " +
      "`missing_scopes`, the run fails on it — and " +
      "retry the SAME call with their `id`s here. Those fields are what tells the candidates " +
      "apart, so read them rather than listing connections separately. Each key is the " +
      "integration id itself (`@scope/integration`) — NOT the " +
      "`integrations.<id>` field path the error reports it under. A key naming an " +
      "integration the agent does not declare is refused (400). TOP-LEVEL argument, " +
      (inline ? "alongside `manifest`/`input`" : "alongside `input`") +
      " — pass the object itself; JSON-encoding it is " +
      "refused before the launch.",
    modelId:
      "The model to run on: an `id` of `listModels`. Set it only when the user names a model " +
      "or the task needs another than the one the run gets without it: a saved agent's own, " +
      (inline
        ? "and for kind:inline the organization's default"
        : "else the organization's default") +
      ". An unknown id is a 404.",
    reasoning_level:
      "How far the model goes: how much it thinks, and how many tool calls it makes. Right " +
      "for most runs when omitted: a saved agent keeps its own level" +
      `${inline ? " and an inline run gets" : ", else"} \`${DEFAULT_MODEL_REASONING_LEVEL}\`. ` +
      (inline
        ? "Set `high` on an inline run for an audit, a complete review or a long " +
          "investigation, even when the run only splits the work: the runs it launches get " +
          "its level. "
        : "") +
      "Set any other level, or a saved agent's, only when the user asks for it. A level the " +
      "model does not take is a 400.",
  };
}

/** What naming a space changes, for a run whose children may leave its own. */
const NAMED_SPACE_RULE =
  "\n\nWith `space_id`, the child runs in another space the person has access to, under their role " +
  "there: an agent of that space, with its own integrations, or an inline child. An inline child " +
  "names in its manifest the integrations and skills it needs. Its integrations are this run's " +
  "only, with this run's tools, `api_call` limit and connections where the manifest says nothing, " +
  "and never more. Its skills come from that space, and its workspace is its own.";

function runDescription({ namedSpaces }: RunOptions): string {
  return (
    "Launch a child run of this run and get its result. " +
    `\`${CHILD_RUN_CALL}\` is enough: the child ` +
    `can do what this run can, except launch runs${namedSpaces ? " or act in Appstrate" : ""}, ` +
    "with the same tools, skills, connections, model, " +
    'reasoning level and workspace. `kind: "agent"` launches an agent of this space (`scope` + ' +
    "`name`) with its own. A child knows only what this call gives it and receives nothing more once " +
    "launched: launch one that needs another's result after that result has come, and give it that " +
    "result or its files.\n\n" +
    "Several calls in one turn run side by side. A call waits for its child to end and returns its " +
    "result (its `output`, or else its last message) and the files it published. " +
    `${START_RUN_WARNINGS_PHRASE}. Say so with the child's result. With ` +
    "`wait: false` it returns once the child is launched: end your turn with one short sentence " +
    "and no tool call, and a message brings you that result when the child ends. Launch a failed " +
    "child again only with what made it fail changed; otherwise go on without it and say that it " +
    "failed. This run does not end while a child is running: cancel with `cancel_run` one you no " +
    `longer need. At most ${RUN_TREE_MAX_LIVING_DESCENDANTS} runs of this run's tree run at once.\n\n` +
    "A child that ends `input_required` asks you `question`, which says how to answer. This run, or a " +
    "later one of its conversation, may answer.\n\n" +
    "In the shared workspace nothing is locked: give children running side by side paths of their " +
    'own, or `workspace: "separate"`. What they write under `./outputs/` is published when the run ' +
    "that owns the workspace ends.\n\n" +
    "An inline child has the time this run has left, unless `manifest.timeout` (in seconds) gives " +
    "it less, and always has `publish_file`, which no manifest declares.\n\n" +
    "To give an inline child less, name what it holds of this run's in `manifest.dependencies`, " +
    'as objects: `{"integrations": {"@scope/name": "^1.0.0"}, "skills": {}}`. It then holds those ' +
    "only, with this run's tools of each. " +
    '`manifest.integrations_configuration["@scope/name"].tools` narrows them to those it lists, ' +
    "without the prefix your own tool names carry; a child launches runs only when " +
    "`start_run` is listed there. For a structured result, set `manifest.output.schema`: it gives " +
    "the child its `output` tool and makes it return that shape. Without it the child has no " +
    "`output` tool, and its last message is its result." +
    (namedSpaces ? NAMED_SPACE_RULE : "")
  );
}

function runArguments({
  namedSpaces,
}: RunOptions): Record<StartRunArgument | "workspace" | "wait", ArgumentText> {
  return {
    kind: "What to launch",
    scope: 'Required for kind "agent": its scope, e.g. "@acme"',
    name: 'Required for kind "agent": its name',
    version: 'kind "agent": a published version; omitted, the latest',
    message: MESSAGE_ARGUMENT,
    input: "The child run's parameters, by its input schema",
    previous_response_id: continueRunRule(true) + ASKED_RUN,
    answer: ANSWER_ARGUMENT,
    manifest: 'Required for kind "inline": the partial AFPS manifest',
    prompt: 'Required for kind "inline": the task, as a top-level argument',
    context_files: 'kind "inline": appfile:// URIs of files to give the child',
    connection_overrides: "Connection ids per integration; an inline child takes only this run's",
    modelId:
      "The id of the model the child runs on, when the task names one or needs another; an " +
      "unknown one is refused with those you may name",
    reasoning_level:
      "How far the child goes, in thinking and in tool calls. This run's own when omitted, " +
      'which is right for most; "high" for an audit or a complete review',
    workspace: {
      type: "string",
      enum: ["shared", "separate"],
      description: 'Run in this run\'s workspace ("shared", the default) or in one of its own',
    },
    wait: { type: "boolean", description: "Wait for the child to end (default true)" },
    ...(namedSpaces
      ? {
          space_id: {
            type: "string",
            description: "The id of the space the child runs in; omitted, this run's own",
          },
        }
      : {}),
  };
}

/** The descriptor of `start_run` for one caller. */
export function startRunTool(
  options: StartRunToolOptions,
): Pick<Tool, "description" | "inputSchema"> {
  const run = options.audience === "run";
  return {
    description: run ? runDescription(options) : serverDescription(options),
    inputSchema: {
      type: "object",
      properties: argumentProperties(
        run ? runArguments(options) : serverArguments(options),
      ) as Tool["inputSchema"]["properties"],
      required: ["kind"],
      // A run's own loop judges a call on this schema before the tool does: left open, an argument
      // it does not declare reaches the tool, whose refusal names those it takes.
      additionalProperties: run,
    },
  };
}
