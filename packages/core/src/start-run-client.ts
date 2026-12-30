// SPDX-License-Identifier: Apache-2.0

import { isFileProducedByRun } from "./file-uri.ts";
import { asRecordOrNull } from "./safe-json.ts";
import { encodePackageIdPath, parseScopedName, toSlug } from "./naming.ts";
import { terminalRunStatusValues } from "./run-status.ts";
import { PLATFORM_INTEGRATION_ID, PLATFORM_INTEGRATION_RANGE } from "./integration.ts";
import { AFPS_SCHEMA_URLS, AFPS_SCHEMA_VERSION } from "./validation.ts";
import {
  ANSWER_TEXT_MAX_CHARS,
  QUESTION_REPLY_FORMS,
  readQuestionReply,
  type QuestionReply,
} from "./question.ts";
import {
  MODEL_REASONING_LEVELS,
  modelReasoningLevelSchema,
  type ModelGenerationSettings,
} from "./model-generation.ts";

/**
 * Fallback wait ceiling for a caller that has no deadline of its own.
 *
 * A caller that DOES have one (a chat turn, whose ceiling is
 * `CHAT_TURN_DEADLINE_MS` = 10 min) must pass `maxMs` derived from it. See
 * `apps/api/src/services/chat-messages/run-budget.ts`.
 */
export const START_RUN_MAX_MS = 30 * 60_000;
export const START_RUN_BACKOFF_MS = 500;

/**
 * What a `done:false` result asks of its reader (`error` only ever reports the run's own
 * failure). Not of the chat, whose conversation the run's end resumes.
 */
export const START_RUN_RESUME_INSTRUCTION =
  "The run is still going: never call `start_run` again for it — read its outcome " +
  "with `getRun` on its `id`.";

/**
 * The same for the chat, which each such result repeats: "end your turn" alone makes models call a
 * tool instead, so it says what to write.
 */
export const START_RUN_CHAT_RESUME =
  "The run goes on without you: when it ends, a new turn of this conversation brings you its " +
  "result. Launch a run that needs that result in that later turn, not now. With nothing else to " +
  "do, end your turn with one short sentence telling the user what is under way, and no tool " +
  "call: that is how you wait. Neither a second launch nor `getRun` makes the result come sooner.";

/** How to answer a run that ended on a question, told beside its questions wherever they are read. */
export const START_RUN_HOW_TO_ANSWER =
  'Answer with `start_run`: `kind: "answer"`, `previous_response_id` the `id` of this run, ' +
  `\`answer\`: ${QUESTION_REPLY_FORMS}, and \`space_id\`, if you take one, the space it ran in. ` +
  "Answer what you know; ask the person for what only they know, then answer. The run you launch " +
  "goes on from there.";

/** The same, where the run waits for the person and its reader may not answer: a run, in their place. */
export const START_RUN_NOT_YOURS_TO_ANSWER =
  "It waits for the person you act for, and refuses your answer: put its question, with every " +
  "option, in your own result.";

/**
 * Inline ceiling for a run's `result`, and for its `error`, inside a tool result (≈8k tokens):
 * nothing else bounds them in a model's context. Not lower, because reading a cut result whole
 * costs a round-trip.
 */
export const RUN_RESULT_INLINE_MAX_BYTES = 32 * 1024;

const TEXT_ENCODER = new TextEncoder();
/** Non-fatal: a head cut mid-codepoint yields U+FFFD rather than throwing. */
const TEXT_DECODER = new TextDecoder();

export const START_RUN_TERMINAL_STATUSES = new Set<string>(terminalRunStatusValues);

export interface StartRunStep {
  payload: Record<string, unknown>;
  isError?: boolean;
}

/** A published run file, projected for the tool result the model reads. */
export interface StartRunFile {
  id: string;
  uri: string;
  name: string;
  mime: string;
  size: number;
}

export interface StartRunLaunch {
  runId: string;
  launchRecord: Record<string, unknown>;
  preliminary: Record<string, unknown>;
  startedAtMs: number;
}

export type StartRunHeaders = Headers | Record<string, string> | Array<[string, string]>;

/**
 * Request header asking the run-kickoff routes to mint a hosted-connect session
 * for every actor-actionable item of a `missing_integration_connection` 409 (and
 * the credential proxy's tool routes, for a connection-selection 409, and its
 * integrations listing, for each `refusal`) and
 * return it as `connect_url` on that item (RFC 6750 / Arcade.dev pattern: the
 * error carries the remedy, so nothing has to be called to obtain it).
 *
 * A minted `connect_url` is a bearer capability that creates a connection AS
 * the calling actor. Set this header ONLY from a caller that either renders the
 * connect card itself (the chat) or hands the link straight to the human who is
 * that actor — the external MCP `start_run`, `search` / `describe` (integration
 * tools) and `call_integration_tool` tools qualify, because the model driving them already
 * receives a `connect_url` from `initiateIntegrationConnect` on that very same
 * path, so this is not a new exposure class. Never set it from
 * a caller that logs its responses, persists them, or forwards them to a third
 * party; the dashboard, the CLI, the GitHub Action, the scheduler and dry-run
 * validation all leave it unset and keep driving the connect kickoff themselves.
 *
 * For a run, sent on the LAUNCH request only; the poll loop never carries it.
 */
export const RUN_CONNECT_OFFERS_HEADER = "X-Appstrate-Connect-Offers";

/** The model a user chose for the inline runs a conversation launches, and its generation override. */
export interface InlineRunModel {
  modelId: string;
  generation?: ModelGenerationSettings;
}

export interface StartRunClientOptions {
  origin: string;
  headers: StartRunHeaders;
  fetch: typeof fetch;
  signal?: AbortSignal;
  maxMs?: number;
  backoffMs?: number;
  /**
   * Opt into {@link RUN_CONNECT_OFFERS_HEADER} on the launch request. Read the
   * header's note before setting it: it decides whether a live connect link
   * reaches this caller's error payload.
   */
  connectOffers?: boolean;
  /**
   * The model the USER chose for inline launches, and its generation override, written into the
   * `POST /api/runs/inline` body as `modelId` / `generation`. It wins over the `modelId` and
   * `reasoning_level` arguments: a call that names another is refused before the launch. Ignored
   * for `kind: "agent"`. The route judges it like any explicit `modelId`.
   */
  inlineRunModel?: InlineRunModel;
  /** As in {@link ShapeStartRunOptions}. */
  textAnswer?: boolean;
  /** The run of the call, launched already: it is followed, and nothing is launched. */
  launched?: StartRunLaunch;
}

/** What a call launches of its own, beside the agent or the inline run it names. */
interface NewRunRequest {
  /** What is said to the agent, for the launch to validate. */
  message?: Record<string, unknown>;
  input?: Record<string, unknown>;
  /** The map's values are the launch's to validate. */
  connectionOverrides?: Record<string, unknown>;
  /** The org model id the call names, for the launch to look up. */
  modelId?: string;
  /** The generation settings the call sets, over the stored ones. */
  generation?: ModelGenerationSettings;
  /** The run to continue, for the launch to judge. */
  previousResponseId?: string;
}

/** What a `start_run` call launches, its arguments checked and its inline manifest completed. */
export type StartRunRequest =
  | (NewRunRequest & {
      kind: "agent";
      packageId: string;
      version?: string;
    })
  | (NewRunRequest & {
      kind: "inline";
      manifest: Record<string, unknown>;
      prompt: string;
      contextFiles?: unknown[];
    })
  /** The run that answers `previousResponseId`, which says all of what it runs. */
  | (Pick<NewRunRequest, "message" | "connectionOverrides"> & {
      kind: "answer";
      previousResponseId: string;
      answer: QuestionReply;
    });

interface ShapeStartRunOptions {
  /**
   * The launch is a run's child: an INLINE manifest gets neither the default `output` schema nor
   * `@appstrate/platform` ({@link INLINE_MANIFEST_RULE}). Its parent's launch says what it holds.
   */
  childRun?: boolean;
  /** An INLINE run answers in its last message: its manifest gets no default `output` schema. */
  textAnswer?: boolean;
  /** The arguments the caller's tool declares besides and has taken off: a refusal lists them too. */
  callerArguments?: readonly string[];
}

export interface StartRunLaunchResult {
  ok: true;
  launch: StartRunLaunch;
  /** HTTP status of the launch POST, for the caller's launch-outcome telemetry. */
  launchStatus: number;
}

export interface StartRunFailureResult {
  ok: false;
  step: StartRunStep;
}

/**
 * `asRecordOrNull` for this file's optional arguments. Not named `asRecord`: `safe-json.ts` exports
 * that name for a helper returning `{}`, which is truthy, on a non-object.
 */
function asRecordOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return asRecordOrNull(value) ?? undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

type MaterializedManifest =
  | { manifest: Record<string, unknown>; error?: undefined }
  | { manifest?: undefined; error: string };

/**
 * The least a run gives its `start_run` to launch a child, which inherits the rest. The tool's
 * description and the chat's prompt, which has a lead run told how to launch its children, both
 * show it: a lead told another shape has its first calls refused.
 */
export const CHILD_RUN_CALL =
  '{"kind": "inline", "manifest": {"display_name": "…"}, "prompt": "…"}';

/**
 * When to pass `previous_response_id`, told to every model that launches runs; `inline` to one that
 * composes some.
 */
export const continueRunRule = (inline: boolean): string =>
  "The `id` of a finished run of the same agent to continue" +
  (inline ? ", or of an inline run, which another inline run continues" : "") +
  ". Set it when the request follows up on " +
  "what that run did: a correction, a question about its result, the next step of the same work. " +
  "The new run then knows that run's whole exchange, and the files of the earlier runs come back " +
  "by themselves, so `message` and `input` say only what is new" +
  (inline ? " (for an inline run its `prompt`, beside the `manifest` it needs)" : "") +
  ". Leave it out for a new task, even for the same agent.";

/** What `materializeInlineManifest` does, told to whoever composes an inline run. */
export const INLINE_MANIFEST_RULE =
  "For an inline `start_run`, `manifest` is a PARTIAL canonical AFPS manifest: normally set only a " +
  "concise task-specific `display_name` plus the dependencies/configuration the task needs. " +
  "The platform derives `name` and fills the top-level fields you omit with AFPS boilerplate " +
  "and an open object `output` schema; every field you provide replaces its default verbatim, " +
  "except the tables keyed by package id, which receive defaults entry by entry: the platform " +
  "adds the `@appstrate/platform` dependency unless `dependencies.integrations` already names " +
  "it, and selects its `log` tool in `integrations_configuration` unless either " +
  "`dependencies.integrations` or `integrations_configuration` names it (the dependency alone " +
  "keeps its `default_tools`). It never changes your entries: leave `@appstrate/platform` out " +
  "of both tables unless the run needs another of its tools, and then list `log` with them — a " +
  "run whose selection omits `log` cannot write its own progress entries, whatever its `prompt` asks. " +
  "A complete deterministic manifest may override every field, including " +
  "a strict `output.schema`; the run has the `output` tool exactly when its manifest declares " +
  "a non-empty `output.schema`. The run has a workspace (shell commands, files to read and " +
  "write, a skill's scripts) only when `dependencies.integrations` names `@appstrate/sandbox` " +
  "or another integration with a local source: declare it whenever the task needs one.";

/**
 * Turn the concise manifest accepted by `start_run` into the one canonical
 * AFPS manifest sent to the inline-run route, as {@link INLINE_MANIFEST_RULE}
 * states. A `dependencies` or `dependencies.integrations` value that is not an
 * object is left as written, for manifest validation to refuse.
 */
function materializeInlineManifest(
  manifest: Record<string, unknown>,
  { childRun, textAnswer }: ShapeStartRunOptions,
): MaterializedManifest {
  const hasOwn = (key: string): boolean => Object.prototype.hasOwnProperty.call(manifest, key);

  let derivedName: string | undefined;
  if (!hasOwn("name")) {
    const displayName = asString(manifest.display_name)?.trim();
    const slug = displayName ? toSlug(displayName) : "";
    if (!slug) {
      return {
        error:
          "`manifest` must provide `display_name` (used to derive `name`) or an explicit " +
          "canonical `name` for kind:'inline'.",
      };
    }
    derivedName = `@inline/${slug}`;
  }

  const defaults: Record<string, unknown> = {};
  if (!hasOwn("$schema")) defaults.$schema = AFPS_SCHEMA_URLS.agent;
  if (!hasOwn("schema_version")) defaults.schema_version = AFPS_SCHEMA_VERSION;
  if (!hasOwn("name")) defaults.name = derivedName;
  if (!hasOwn("type")) defaults.type = "agent";
  if (!hasOwn("version")) defaults.version = "1.0.0";
  if (!childRun && !textAnswer && !hasOwn("output")) {
    defaults.output = {
      schema: { type: "object", properties: {}, additionalProperties: true },
    };
  }

  const materialized: Record<string, unknown> = { ...defaults, ...manifest };
  if (childRun) return { manifest: materialized };
  const names = (table: Record<string, unknown>): boolean =>
    Object.prototype.hasOwnProperty.call(table, PLATFORM_INTEGRATION_ID);

  const dependencies = hasOwn("dependencies") ? asRecordOrNull(manifest.dependencies) : {};
  const integrations =
    dependencies && Object.prototype.hasOwnProperty.call(dependencies, "integrations")
      ? asRecordOrNull(dependencies.integrations)
      : {};
  const configuration = hasOwn("integrations_configuration")
    ? asRecordOrNull(manifest.integrations_configuration)
    : {};

  if (dependencies && integrations && !names(integrations)) {
    materialized.dependencies = {
      ...dependencies,
      integrations: { ...integrations, [PLATFORM_INTEGRATION_ID]: PLATFORM_INTEGRATION_RANGE },
    };
    if (configuration && !names(configuration)) {
      materialized.integrations_configuration = {
        ...configuration,
        [PLATFORM_INTEGRATION_ID]: { tools: ["log"] },
      };
    }
  }

  return { manifest: materialized };
}

/**
 * Every top-level argument the `start_run` tool declares.
 *
 * THE reason this list exists as data: the launch body is built from an
 * ALLOWLIST, and the MCP transport does not validate tool arguments. So an
 * argument the dispatch below does not read is not "rejected", it is
 * INVISIBLE — it never reaches the route, the route cannot answer with its
 * field-precise 400, the launch 201s, and the run executes without it. The
 * model reads a normal success and reports work it did on an input the run
 * never had. That failure mode has no other place to be caught.
 *
 * A caller's own arguments (`wait`, `workspace`) are not in it: each takes them off first. What a
 * model is told of each one here is the API's to write (`services/start-run-tool.ts`).
 */
const START_RUN_ARGUMENTS = [
  "kind",
  "scope",
  "name",
  "version",
  "message",
  "input",
  "manifest",
  "prompt",
  "connection_overrides",
  "context_files",
  "modelId",
  "reasoning_level",
  "previous_response_id",
  "answer",
] as const;
export type StartRunArgument = (typeof START_RUN_ARGUMENTS)[number];

/**
 * Refuse any argument the tool does not declare.
 *
 * Generic on purpose: one membership test covers every near-miss
 * (`context_file`, `contextFiles`, `files`, …) rather than a hand-listed set
 * that lets the rest through to the silent drop this exists to prevent.
 */
function unknownArgumentsError(
  args: Record<string, unknown>,
  accepted: readonly string[],
): { error: string; arguments: string[] } | undefined {
  const unknown = Object.keys(args).filter((k) => !accepted.includes(k) && args[k] !== undefined);
  if (unknown.length === 0) return undefined;

  return {
    error:
      `Unknown argument${unknown.length > 1 ? "s" : ""} ${unknown.map((k) => `\`${k}\``).join(", ")}. ` +
      `This tool accepts only: ${accepted.map((k) => `\`${k}\``).join(", ")}. ` +
      "An unrecognised argument is not applied, so it is refused here rather than ignored.",
    arguments: unknown,
  };
}

/** What `kind: "answer"` takes, beside its caller's own arguments. */
const ANSWER_ARGUMENTS: readonly StartRunArgument[] = [
  "kind",
  "previous_response_id",
  "answer",
  "message",
  "connection_overrides",
];

/** Whether an argument says anything: a model may fill those it leaves out with nothing. */
export function saysSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  return typeof value !== "object" || Object.keys(value).length > 0;
}

/** Why a launch was refused before dispatch: an argument absent, undeclared, or malformed. */
export type StartRunArgumentCode = "missing_argument" | "unknown_argument" | "invalid_argument";

/**
 * A launch refused before dispatch: the code, the prose, the arguments at fault
 * and, when given, what they accept.
 */
function refuseArguments(
  code: StartRunArgumentCode,
  error: string,
  args: readonly string[],
  accepted?: readonly string[],
): StartRunFailureResult {
  const payload = { code, error, arguments: args, ...(accepted ? { accepted } : {}) };
  return { ok: false, step: { payload, isError: true } };
}

/**
 * The refusal of `names`, each absent (`undefined` or `null`) or present but
 * unusable. Its code holds for every argument it lists: the absent ones as
 * `missing_argument` when there are any, otherwise all of them as
 * `invalid_argument`.
 */
function refuseUnusable(
  args: Record<string, unknown>,
  names: readonly string[],
  error: string,
): StartRunFailureResult {
  const absent = names.filter((name) => args[name] === undefined || args[name] === null);
  return absent.length > 0
    ? refuseArguments("missing_argument", error, absent)
    : refuseArguments("invalid_argument", error, names);
}

/** What each argument that must be a JSON object holds, as its refusal says it. */
const OBJECT_ARGUMENTS = {
  message:
    "holding what is said to the agent, its `text` and its `files` " +
    '(`{"text": "…", "files": ["appfile://file_abc123"]}`, both optional)',
  input: 'mapping each input field to its value (`{"field": "value"}`)',
};

/**
 * The tool's `message` or `input` argument.
 *
 * Refused when present but not a plain object, for the reason
 * {@link START_RUN_ARGUMENTS} states: both dispatch branches guard the
 * assignment with an object test, so a JSON-encoded string or a bare array —
 * the two shapes a model actually produces, and the two the MCP transport
 * cannot reject — were dropped silently. The agent branch made it worse: with
 * `input` dropped the launch body is empty, and an empty body is sent as NO
 * body, which the route accepts as "no input". The run then executes on the
 * agent's stored defaults and answers 201.
 */
function objectArgument(
  args: Record<string, unknown>,
  name: keyof typeof OBJECT_ARGUMENTS,
): { value?: Record<string, unknown>; error?: string } {
  const value = args[name];
  if (value === undefined || value === null) return {};
  const record = asRecordOrUndefined(value);
  if (record) return { value: record };
  return {
    error:
      `\`${name}\` must be a JSON object ${OBJECT_ARGUMENTS[name]}` +
      (typeof value === "string" ? " — pass the object itself, not a string." : ".") +
      ` Omit the argument entirely when the run needs no ${name}.`,
  };
}

/**
 * The tool's file argument (fan-in by reference), checked for a shape the launch body can carry.
 * The MCP transport does not validate tool arguments: a wrong-typed value (a single URI passed
 * bare, a JSON-encoded array) is refused here, or the run would start with nothing mounted and no
 * layer would say so. An empty array mounts nothing and forwards nothing.
 */
function contextFilesArgument(args: Record<string, unknown>): {
  uris?: unknown[];
  error?: string;
} {
  const value = args.context_files;
  if (value === undefined || value === null) return {};
  if (!Array.isArray(value)) {
    return {
      error:
        "`context_files` must be a JSON array of appfile:// URIs (e.g. " +
        '`["appfile://file_abc123"]`)' +
        (typeof value === "string"
          ? " — pass the array itself, not a single URI and not a JSON-encoded string."
          : ".") +
        " Omit the argument entirely when the run needs no file.",
    };
  }
  return value.length > 0 ? { uris: value } : {};
}

/** Take `wait` off a call's arguments, which the launch refuses; the caller defaults and caps it. */
export function takeStartRunWait(
  rawArgs: unknown,
): { ok: true; args: Record<string, unknown>; waitSeconds?: number } | StartRunFailureResult {
  const { wait, ...args } = asRecordOrUndefined(rawArgs) ?? {};
  if (wait === undefined) return { ok: true, args };
  if (typeof wait === "number" && Number.isInteger(wait) && wait >= 0) {
    return { ok: true, args, waitSeconds: wait };
  }
  return refuseArguments(
    "invalid_argument",
    "`wait` must be a non-negative integer number of seconds.",
    ["wait"],
  );
}

const CONNECTION_OVERRIDES_SHAPE = '`{"@scope/integration": ["<connection_id>", ...]}`';

/**
 * The tool's `connection_overrides` argument — the documented remedy for a
 * `409 must_choose_connection`, where the model must name the connections to
 * bind on each ambiguous integration and retry.
 *
 * Refused before dispatch whenever it is present but does not resolve to a
 * plain object. The MCP transport does not validate tool arguments, so a
 * wrong-typed value is otherwise dropped on the floor: the launch answers the
 * IDENTICAL 409, with nothing in it saying the argument was ignored, and the
 * retry loop has no exit. This is the only place that signal can exist. A
 * string gets its own message because it names the real mistake (a JSON-encoded
 * map); an array / number / boolean / `null` gets the generic one. Validating
 * the map's VALUES stays server-side — the route answers those with a
 * field-precise 400.
 */
function connectionOverridesArgument(args: Record<string, unknown>): {
  overrides?: Record<string, unknown>;
  error?: string;
} {
  const present = args.connection_overrides !== undefined;
  if (typeof args.connection_overrides === "string") {
    return {
      error:
        "`connection_overrides` must be a JSON object mapping each integration id to an array " +
        `of connection ids (${CONNECTION_OVERRIDES_SHAPE}), not a string. Pass the ` +
        "object itself — do not JSON-encode it.",
    };
  }
  const overrides = asRecordOrUndefined(args.connection_overrides);
  if (!overrides && present) {
    return {
      error:
        "`connection_overrides` must be a JSON object mapping each integration id to an array " +
        `of connection ids (${CONNECTION_OVERRIDES_SHAPE}). Omit the argument ` +
        "entirely when you have no connection to pin.",
    };
  }
  return { overrides };
}

/** The launch's `warnings` on every payload: the run resource the poll reads lacks them. */
export function withLaunchWarnings(
  payload: Record<string, unknown>,
  launchRecord: Record<string, unknown>,
): Record<string, unknown> {
  const warnings = launchRecord.warnings;
  return { ...payload, warnings: Array.isArray(warnings) ? warnings : [] };
}

export function isStartRunTerminalStatus(status: unknown): boolean {
  return typeof status === "string" && START_RUN_TERMINAL_STATUSES.has(status);
}

/**
 * Project a run record onto the documented start_run payload —
 * `{ id, packageId, status, done, result?, question?, error? }` (the last three only once
 * `done`). A run that gave no `result` has its last message for one, `{ message }`
 * (`final_message` of the run resource). One that ended `input_required` has its `question`,
 * `{ questions, how_to_answer }`, from the `question` of the record: what it asked, and whether its
 * reader is the one it waits for. The full run resource also
 * carries operational fields (cost, token usage, timestamps) the model has no use for: the chat UI
 * already renders live progress and metrics from the run's SSE stream, and a model that sees a cost
 * or a duration tends to quote it back at the user. A caller that genuinely needs the full resource
 * reads `getRun`.
 * A key added here must be added to the API's closed `StartRunResult` component too (parity test).
 */
export function projectStartRunPayload(
  run: Record<string, unknown> | undefined,
  done: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    id: asString(run?.id) ?? null,
    packageId: asString(run?.packageId) ?? null,
    status: asString(run?.status) ?? null,
    done,
  };
  if (!done) return payload;
  const message = asString(run?.final_message);
  if (run?.result !== undefined && run.result !== null) payload.result = run.result;
  else if (message) payload.result = { message };
  const question = asRecordOrUndefined(run?.question);
  const questions = asRecordOrUndefined(question?.asked)?.questions;
  if (Array.isArray(questions)) {
    const notYours = question?.can_answer === false && asString(question.awaiting) !== undefined;
    payload.question = {
      questions,
      how_to_answer: notYours ? START_RUN_NOT_YOURS_TO_ANSWER : START_RUN_HOW_TO_ANSWER,
    };
  }
  const error = asString(run?.error);
  if (error) payload.error = error;
  return payload;
}

/**
 * UTF-8 byte length of `value`'s JSON serialization, or null when it does not
 * serialize (cycle, or a value `JSON.stringify` maps to `undefined`).
 */
function serializedResultBytes(value: unknown): Uint8Array | null {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return null;
  }
  return typeof json === "string" ? TEXT_ENCODER.encode(json) : null;
}

function cutError(payload: Record<string, unknown>): Record<string, unknown> {
  if (typeof payload.error !== "string") return payload;
  const bytes = TEXT_ENCODER.encode(payload.error);
  if (bytes.length <= RUN_RESULT_INLINE_MAX_BYTES) return payload;
  const head = TEXT_DECODER.decode(bytes.slice(0, RUN_RESULT_INLINE_MAX_BYTES));
  return { ...payload, error: `${head}… (cut: ${bytes.length} bytes)` };
}

/**
 * Cut the oversized `result` and `error` of a terminal start_run payload to
 * {@link RUN_RESULT_INLINE_MAX_BYTES} bytes each; the run row holds both whole. `result` gives way
 * to `result_head`: under the same key, a shortened value reads as complete. `readRest` names the
 * tool the payload's reader has to read the rest.
 */
export function truncateStartRunPayload(
  payload: Record<string, unknown>,
  readRest = "call `getRun` to read it",
): Record<string, unknown> {
  const bounded = cutError(payload);
  if (bounded.result === undefined || bounded.result === null) return bounded;
  const bytes = serializedResultBytes(bounded.result);
  if (bytes === null || bytes.length <= RUN_RESULT_INLINE_MAX_BYTES) return bounded;

  const { result: _full, ...rest } = bounded;
  const runId = asString(payload.id);
  return {
    ...rest,
    truncated: true,
    result_size_bytes: bytes.length,
    result_head: TEXT_DECODER.decode(bytes.slice(0, RUN_RESULT_INLINE_MAX_BYTES)),
    message:
      `This run's result is ${bytes.length} bytes, over the ` +
      `${RUN_RESULT_INLINE_MAX_BYTES}-byte inline limit for a tool result. ` +
      `\`result_head\` holds its first ${RUN_RESULT_INLINE_MAX_BYTES} bytes as JSON text ` +
      `(a prefix — not parseable on its own). The complete result is stored on the run` +
      `${runId ? ` (\`${runId}\`)` : ""}: ${readRest}, and only if the ` +
      `head does not already answer the question. A deliverable meant for the user ` +
      `belongs in a file the run publishes, not in this payload.`,
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason ?? new Error("Aborted");
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason ?? new Error("Aborted"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function apiUrl(origin: string, path: string): string {
  return new URL(path, origin).toString();
}

async function readJsonResponse(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function jsonHeaders(headers: StartRunHeaders): Headers {
  const next = new Headers(headers);
  next.set("content-type", "application/json");
  return next;
}

function deadlineError(): Error {
  return new Error("start_run deadline exceeded");
}

function isDeadlineError(err: unknown): boolean {
  return err instanceof Error && err.message === "start_run deadline exceeded";
}

async function fetchWithDeadline(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit,
  timeoutMs: number,
  parentSignal: AbortSignal | undefined,
): Promise<Response> {
  if (timeoutMs <= 0) throw deadlineError();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(deadlineError()), timeoutMs);
  const onAbort = () => controller.abort(parentSignal?.reason ?? new Error("Aborted"));

  try {
    throwIfAborted(parentSignal);
    parentSignal?.addEventListener("abort", onAbort, { once: true });
    return await fetchImpl(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onAbort);
  }
}

/** The server clamps `wait` to its own ceiling, so the client asks for all it has left. */
function waitQueryForRemainingMs(remainingMs: number): string {
  return String(Math.max(0, Math.floor(remainingMs / 1000)));
}

/** The tool's `modelId` and `reasoning_level` arguments, as the launch bodies carry them. */
function modelArguments(
  args: Record<string, unknown>,
): Pick<NewRunRequest, "modelId" | "generation"> | { error: string; argument: string } {
  const { modelId, reasoning_level: level } = args;
  if (modelId !== undefined && !asString(modelId)) {
    return { error: "`modelId` must be the id of a model, as a string.", argument: "modelId" };
  }
  const parsed = modelReasoningLevelSchema.optional().safeParse(level);
  if (!parsed.success) {
    return {
      error: `\`reasoning_level\` must be one of ${MODEL_REASONING_LEVELS.map((l) => `\`${l}\``).join(", ")}.`,
      argument: "reasoning_level",
    };
  }
  return {
    ...(modelId !== undefined ? { modelId: modelId as string } : {}),
    ...(parsed.data ? { generation: { reasoning_level: parsed.data } } : {}),
  };
}

/** Check a `start_run` call's arguments and shape its launch; nothing is sent. */
export function shapeStartRun(
  rawArgs: unknown,
  opts: ShapeStartRunOptions = {},
): { ok: true; request: StartRunRequest } | StartRunFailureResult {
  const args = asRecordOrUndefined(rawArgs) ?? {};
  const kind = asString(args.kind);

  const accepted = [...START_RUN_ARGUMENTS, ...(opts.callerArguments ?? [])];
  const unknownArgs = unknownArgumentsError(args, accepted);
  if (unknownArgs) {
    return refuseArguments("unknown_argument", unknownArgs.error, unknownArgs.arguments, accepted);
  }

  const messageArg = objectArgument(args, "message");
  if (messageArg.error) {
    return refuseArguments("invalid_argument", messageArg.error, ["message"]);
  }

  const inputArg = objectArgument(args, "input");
  if (inputArg.error) {
    return refuseArguments("invalid_argument", inputArg.error, ["input"]);
  }

  const connectionOverrides = connectionOverridesArgument(args);
  if (connectionOverrides.error) {
    return refuseArguments("invalid_argument", connectionOverrides.error, ["connection_overrides"]);
  }

  const contextFilesArg = contextFilesArgument(args);
  if (contextFilesArg.error) {
    return refuseArguments("invalid_argument", contextFilesArg.error, ["context_files"]);
  }

  const model = modelArguments(args);
  if ("error" in model) {
    return refuseArguments("invalid_argument", model.error, [model.argument]);
  }

  const { previous_response_id: previous } = args;
  const previousResponseId = asString(previous);
  if (previous !== undefined && !previousResponseId) {
    return refuseArguments(
      "invalid_argument",
      "`previous_response_id` must be the id of the run to continue, as a string. Omit the " +
        "argument when the run continues none.",
      ["previous_response_id"],
    );
  }

  const forAnyKind = {
    ...(messageArg.value ? { message: messageArg.value } : {}),
    ...(connectionOverrides.overrides
      ? { connectionOverrides: connectionOverrides.overrides }
      : {}),
  };
  if (kind === "answer") return shapeAnswer(args, forAnyKind);
  if (saysSomething(args.answer)) {
    return refuseArguments("invalid_argument", "`answer` is only supported for kind:'answer'.", [
      "answer",
    ]);
  }

  const contextFiles = contextFilesArg.uris;
  const shared = {
    ...model,
    ...forAnyKind,
    ...(inputArg.value ? { input: inputArg.value } : {}),
    ...(previousResponseId ? { previousResponseId } : {}),
  };
  if (kind === "agent") {
    // `context_files` works by synthesizing an input field on the manifest,
    // which only an inline run owns. A published agent's `input.schema` is a
    // versioned contract the platform must not rewrite — reject explicitly
    // rather than dropping the argument, which would mount nothing and leave
    // the model believing the files were delivered.
    if (contextFiles) {
      return refuseArguments(
        "invalid_argument",
        "`context_files` is only supported for kind:'inline'. To give a published " +
          "agent a file, pass its appfile:// URI in `message.files` when it takes attachments, " +
          "or through one of the file fields declared in the agent's own input schema " +
          '(`format:"uri"` + `contentMediaType`), via the `input` argument.',
        ["context_files"],
      );
    }
    // Same rule for what defines an inline run: a model that writes its message in `prompt`
    // would otherwise launch an agent that never receives it.
    const inlineOnly = (["manifest", "prompt"] as const).filter((key) => args[key]);
    if (inlineOnly.length > 0) {
      return refuseArguments(
        "invalid_argument",
        `${inlineOnly.map((key) => `\`${key}\``).join(" and ")} ${inlineOnly.length > 1 ? "are" : "is"} ` +
          "only supported for kind:'inline': a saved agent runs its own. Say what this run must do " +
          "in `message` when the agent takes one, else in `input`, in a field the agent's input " +
          "schema declares. An agent that takes neither receives nothing: declare one in its " +
          "manifest first.",
        inlineOnly,
      );
    }
    const scope = asString(args.scope);
    const name = asString(args.name);
    if (!scope || !name) {
      return refuseUnusable(
        args,
        [...(scope ? [] : ["scope"]), ...(name ? [] : ["name"])],
        "`scope` and `name` are required for kind:'agent'.",
      );
    }
    const packageId = `${scope}/${name}`;
    if (!parseScopedName(packageId)) {
      return refuseArguments(
        "invalid_argument",
        `Invalid agent reference: ${packageId} (expected @scope/name).`,
        ["scope", "name"],
      );
    }
    const version = asString(args.version);
    return {
      ok: true,
      request: {
        kind,
        packageId,
        ...(version ? { version } : {}),
        ...shared,
      },
    };
  }
  if (kind === "inline") {
    const manifest = asRecordOrUndefined(args.manifest);
    if (!manifest) {
      return refuseUnusable(args, ["manifest"], "`manifest` is required for kind:'inline'.");
    }
    // Reject a missing top-level prompt before hitting the route: the route's
    // field error alone doesn't tell the model WHERE the prompt goes, and the
    // observed failure mode is nesting it inside the manifest (AFPS agents
    // ship a prompt.md, so models naturally put it there) then retrying blind.
    const prompt = asString(args.prompt);
    if (!prompt) {
      const nested = typeof manifest.prompt === "string";
      return refuseUnusable(
        args,
        ["prompt"],
        nested
          ? "`prompt` was found inside `manifest`. It must be a TOP-LEVEL argument of " +
              "start_run, alongside `manifest` — move it out of the manifest and retry."
          : "`prompt` is required for kind:'inline'. Pass it as a top-level argument " +
              "alongside `manifest` (not inside it).",
      );
    }
    const materialized = materializeInlineManifest(manifest, opts);
    if (!materialized.manifest) {
      return refuseArguments("invalid_argument", materialized.error, ["manifest"]);
    }
    return {
      ok: true,
      request: {
        kind,
        manifest: materialized.manifest,
        prompt,
        ...(contextFiles ? { contextFiles } : {}),
        ...shared,
      },
    };
  }
  return refuseUnusable(args, ["kind"], "`kind` must be 'agent', 'inline' or 'answer'.");
}

function shapeAnswer(
  args: Record<string, unknown>,
  forAnyKind: Pick<NewRunRequest, "message" | "connectionOverrides">,
): { ok: true; request: StartRunRequest } | StartRunFailureResult {
  const others = START_RUN_ARGUMENTS.filter(
    (name) => !ANSWER_ARGUMENTS.includes(name) && saysSomething(args[name]),
  );
  if (others.length > 0) {
    return refuseArguments(
      "invalid_argument",
      `${others.map((name) => `\`${name}\``).join(", ")} cannot be set for kind:'answer': the run ` +
        "that answers runs what the run that asked ran, under the same settings.",
      others,
    );
  }
  const previousResponseId = asString(args.previous_response_id);
  if (!previousResponseId) {
    return refuseUnusable(
      args,
      ["previous_response_id"],
      "`previous_response_id` is required for kind:'answer': the `id` of the run that asked.",
    );
  }
  const answer = readQuestionReply(args.answer);
  if (!answer) {
    return refuseUnusable(
      args,
      ["answer"],
      `\`answer\` is required for kind:'answer': ${QUESTION_REPLY_FORMS}. A text holds ` +
        `${ANSWER_TEXT_MAX_CHARS} characters at most.`,
    );
  }
  return {
    ok: true,
    request: { kind: "answer", previousResponseId, answer, ...forAnyKind },
  };
}

/** Refuse a model or a level that is not the one the user chose for the conversation's inline runs. */
function refuseOverUserModel(
  { modelId, generation }: NewRunRequest,
  chosen: InlineRunModel,
): StartRunFailureResult | undefined {
  const level = generation?.reasoning_level;
  const chosenLevel = chosen.generation?.reasoning_level;
  const refused = [
    ...(modelId && modelId !== chosen.modelId ? ["modelId"] : []),
    ...(level && chosenLevel && level !== chosenLevel ? ["reasoning_level"] : []),
  ];
  if (refused.length === 0) return undefined;
  return refuseArguments(
    "invalid_argument",
    "The user chose that inline runs use this conversation's model and settings: launch again " +
      `without ${refused.map((name) => `\`${name}\``).join(" and ")}.`,
    refused,
  );
}

function launchCall(
  request: StartRunRequest,
  inlineRunModel: InlineRunModel | undefined,
): { path: string; body: Record<string, unknown> } {
  const { message, connectionOverrides, previousResponseId } = request;
  const forAnyKind = {
    ...(message ? { message } : {}),
    ...(connectionOverrides ? { connection_overrides: connectionOverrides } : {}),
  };
  if (request.kind === "answer") {
    return {
      path: `/api/runs/${encodeURIComponent(request.previousResponseId)}/answer`,
      body: { ...request.answer, ...forAnyKind },
    };
  }
  const { input } = request;
  const modelId = inlineRunModel?.modelId ?? request.modelId;
  const generation = { ...request.generation, ...inlineRunModel?.generation };
  const shared = {
    ...forAnyKind,
    ...(input ? { input } : {}),
    ...(modelId ? { modelId } : {}),
    ...(Object.keys(generation).length > 0 ? { generation } : {}),
    ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
  };
  if (request.kind === "agent") {
    const { packageId, version } = request;
    const query = version ? `?${new URLSearchParams({ version })}` : "";
    return {
      path: `/api/agents/${encodePackageIdPath(packageId)}/run${query}`,
      body: shared,
    };
  }
  const { manifest, prompt, contextFiles } = request;
  return {
    path: "/api/runs/inline",
    body: {
      manifest,
      prompt,
      ...shared,
      // Forwarded verbatim: the route resolves each URI through the file ACL.
      ...(contextFiles ? { context_files: contextFiles } : {}),
    },
  };
}

export async function launchStartRun(
  rawArgs: unknown,
  opts: StartRunClientOptions,
): Promise<StartRunLaunchResult | StartRunFailureResult> {
  const startedAtMs = performance.now();
  const signal = opts.signal;
  throwIfAborted(signal);

  const shaped = shapeStartRun(rawArgs, { textAnswer: opts.textAnswer });
  if (!shaped.ok) return shaped;
  const { request } = shaped;
  const chosen = request.kind === "inline" ? opts.inlineRunModel : undefined;
  const refusal =
    request.kind === "inline" && chosen ? refuseOverUserModel(request, chosen) : undefined;
  if (refusal) return refusal;
  const { path, body } = launchCall(request, chosen);
  // Launch-only: `waitForStartRunCompletion` polls with `opts.headers`, so the
  // opt-in cannot leak onto a request that has no 409 to enrich.
  const headers = jsonHeaders(opts.headers);
  if (opts.connectOffers) headers.set(RUN_CONNECT_OFFERS_HEADER, "1");

  const launchRes = await opts.fetch(apiUrl(opts.origin, path), {
    method: "POST",
    headers,
    body: Object.keys(body).length > 0 ? JSON.stringify(body) : undefined,
    signal,
  });
  const launched = await readJsonResponse(launchRes);
  if (!launchRes.ok) {
    return {
      ok: false,
      step: { payload: { status: launchRes.status, body: launched }, isError: true },
    };
  }

  const launchRecord = asRecordOrUndefined(launched);
  const runId = asString(launchRecord?.id);
  if (!launchRecord || !runId) {
    return {
      ok: false,
      step: {
        payload: {
          status: launchRes.status,
          error: "Run launch returned no run id.",
          launch: launched,
        },
        isError: true,
      },
    };
  }

  return {
    ok: true,
    launchStatus: launchRes.status,
    launch: {
      runId,
      launchRecord,
      startedAtMs,
      preliminary: withLaunchWarnings(
        {
          id: runId,
          packageId: asString(launchRecord.packageId) ?? null,
          status: asString(launchRecord.status) ?? null,
          done: false,
        },
        launchRecord,
      ),
    },
  };
}

export async function waitForStartRunCompletion(
  launch: StartRunLaunch,
  opts: StartRunClientOptions,
): Promise<StartRunStep> {
  const signal = opts.signal;
  const maxMs = opts.maxMs ?? START_RUN_MAX_MS;
  const backoffMs = opts.backoffMs ?? START_RUN_BACKOFF_MS;
  const deadline = launch.startedAtMs + maxMs;
  let lastRun: Record<string, unknown> | undefined;

  while (performance.now() < deadline) {
    throwIfAborted(signal);
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) break;
    const pollStart = performance.now();
    let waitRes: Response;
    try {
      waitRes = await fetchWithDeadline(
        opts.fetch,
        apiUrl(
          opts.origin,
          `/api/runs/${encodeURIComponent(launch.runId)}?wait=${waitQueryForRemainingMs(remainingMs)}`,
        ),
        { method: "GET", headers: opts.headers },
        remainingMs,
        signal,
      );
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      if (isDeadlineError(err) || performance.now() >= deadline) break;
      throw err;
    }
    const run = await readJsonResponse(waitRes);
    if (!waitRes.ok) {
      return { payload: { status: waitRes.status, body: run }, isError: true };
    }

    const runRecord = asRecordOrUndefined(run);
    lastRun = runRecord;
    if (isStartRunTerminalStatus(runRecord?.status)) {
      return {
        payload: withLaunchWarnings(projectStartRunPayload(runRecord, true), launch.launchRecord),
      };
    }

    const pollMs = performance.now() - pollStart;
    if (pollMs < backoffMs) {
      await sleep(Math.min(backoffMs - pollMs, deadline - performance.now()), signal);
    }
  }

  return {
    payload: withLaunchWarnings(
      {
        ...projectStartRunPayload(lastRun, false),
        id: launch.runId,
        packageId: asString(lastRun?.packageId) ?? asString(launch.launchRecord.packageId) ?? null,
        status: asString(lastRun?.status) ?? asString(launch.launchRecord.status) ?? null,
      },
      launch.launchRecord,
    ),
  };
}

export async function* startRunSteps(
  rawArgs: unknown,
  opts: StartRunClientOptions,
): AsyncGenerator<StartRunStep> {
  let { launched } = opts;
  if (!launched) {
    const launch = await launchStartRun(rawArgs, opts);
    if (!launch.ok) {
      yield launch.step;
      return;
    }
    launched = launch.launch;
  }
  yield { payload: launched.preliminary };
  yield await waitForStartRunCompletion(launched, opts);
}

/**
 * How many produced-file rows one read asks for. `GET /api/files` clamps
 * `limit` to 100 and answers `hasMore` rather than a cursor, so this is also
 * the ceiling — a run that published more needs paging, not a bigger number.
 */
const RUN_PRODUCED_FILES_PAGE_LIMIT = 100;

/**
 * The `GET /api/files` request path for "the files THIS run produced" — the
 * origin-relative half, so a browser caller can pass it to `fetch` verbatim and
 * a server caller can hand it to {@link apiUrl}.
 *
 * A builder rather than a literal because two independent callers issue the
 * exact same request and must keep issuing the SAME one: {@link fetchRunFiles}
 * below (the `start_run` tool result the model reads) and the chat module's
 * run block (`module-chat/src/ui/use-run-status.ts`), which reads its file
 * chips from this list once the run goes terminal. Two hand-built copies of the query string is how one of them
 * quietly starts reading a different set than the other.
 *
 * `purpose=agent_output` narrows but does not decide: the route answers the
 * run's whole CONTAINER, so a file chained in from an earlier run arrives
 * carrying that purpose. Both callers filter on `runId` themselves.
 */
export function runProducedFilesPath(runId: string): string {
  return `/api/files?runId=${encodeURIComponent(runId)}&purpose=agent_output&limit=${RUN_PRODUCED_FILES_PAGE_LIMIT}`;
}

/**
 * List the agent-output files a run published, projected to the `{ id, uri,
 * name, mime, size }` shape the tool result embeds. Best-effort: any failure
 * (network, non-2xx, malformed body) yields an empty list — a missing file
 * list must never turn a successful run into a tool error.
 *
 * `GET /api/files?runId=…` answers the run's whole file CONTAINER — the files
 * it produced PLUS the ones mounted as its input. Which rows are this run's
 * OUTPUT is {@link isFileProducedByRun}, the same predicate the run page and
 * the chat's run card read.
 */
export async function fetchRunFiles(
  runId: string,
  opts: StartRunClientOptions,
): Promise<StartRunFile[]> {
  try {
    const url = apiUrl(opts.origin, runProducedFilesPath(runId));
    const res = await opts.fetch(url, { method: "GET", headers: new Headers(opts.headers) });
    if (!res.ok) return [];
    const data = asRecordOrUndefined(await readJsonResponse(res))?.data;
    if (!Array.isArray(data)) return [];
    const out: StartRunFile[] = [];
    for (const raw of data) {
      const r = asRecordOrUndefined(raw);
      if (!r || !isFileProducedByRun(r, runId)) continue;
      const id = asString(r?.id);
      const uri = asString(r?.uri);
      const name = asString(r?.name);
      if (!id || !uri || !name) continue;
      out.push({
        id,
        uri,
        name,
        mime: asString(r?.mime) ?? "application/octet-stream",
        size: typeof r?.size === "number" ? r.size : 0,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * The ONE enrichment of a terminal (`done:true`) step: an oversized `result` truncated and the
 * run's published `files` added, so the model can chain them into a follow-up run.
 */
export async function enrichTerminalStartRunStep(
  step: StartRunStep,
  opts: StartRunClientOptions,
): Promise<{ step: StartRunStep; files: StartRunFile[] }> {
  const runId = asString(step.payload.id);
  if (step.payload.done !== true || !runId) return { step, files: [] };
  const files = await fetchRunFiles(runId, opts);
  const payload = truncateStartRunPayload(step.payload);
  return { step: { ...step, payload: files.length > 0 ? { ...payload, files } : payload }, files };
}

/** {@link startRunSteps} with {@link enrichTerminalStartRunStep} applied. */
export async function* startRunStepsWithFiles(
  rawArgs: unknown,
  opts: StartRunClientOptions,
): AsyncGenerator<StartRunStep> {
  for await (const step of startRunSteps(rawArgs, opts)) {
    yield (await enrichTerminalStartRunStep(step, opts)).step;
  }
}
