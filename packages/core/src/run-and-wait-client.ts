// SPDX-License-Identifier: Apache-2.0

import { isFileProducedByRun } from "./file-uri.ts";
import { asRecordOrNull } from "./safe-json.ts";
import { encodePackageIdPath, toSlug } from "./naming.ts";
import { terminalRunStatusValues } from "./run-status.ts";
import { PLATFORM_INTEGRATION_ID, PLATFORM_INTEGRATION_RANGE } from "./integration.ts";
import { AFPS_SCHEMA_URLS, AFPS_SCHEMA_VERSION } from "./validation.ts";
import type { ModelGenerationSettings } from "./model-generation.ts";

/**
 * Fallback wait ceiling for a caller that has no deadline of its own.
 *
 * A caller that DOES have one (a chat turn, whose ceiling is
 * `CHAT_TURN_DEADLINE_MS` = 10 min) must pass `maxMs` derived from it — this
 * default is three times longer than such a turn, so relying on it means waiting
 * for a result the caller will not be alive to read. See
 * `module-chat/src/run-budget.ts`.
 */
export const RUN_AND_WAIT_MAX_MS = 30 * 60_000;
export const RUN_AND_WAIT_BACKOFF_MS = 500;

/**
 * What a `done:false` result asks of its reader (`error` only ever reports the run's own
 * failure). No long-poll advice: the chat reads this with only its closing-reply margin left.
 */
export const RUN_AND_WAIT_RESUME_INSTRUCTION =
  "The run is still going: never call `run_and_wait` again for it — read its outcome " +
  "with `getRun` on its `id`.";

/**
 * Inline ceiling for a run's structured `result` inside a tool result (≈8k
 * tokens of JSON). Above it the payload is TRUNCATED to a head that points back
 * at the run ({@link truncateRunAndWaitPayload}).
 *
 * Sized as a CONTEXT SAFETY NET, not as the fan-in mechanism (that is the
 * prompt's fan-out/fan-in rule). The 32 KB figure is the same order as the
 * tool-result caps production agent harnesses apply, and it is deliberately NOT
 * aggressive: a 4 KB threshold — the first proposal — would have forced a read
 * round-trip on results the chat must read to answer at all, making the common
 * single-run case strictly worse. The audited incident's results were 9–11.6 KB,
 * i.e. comfortably under this bar: it would not have fired there, and it is not
 * claimed to be that fix. What it does earn is a bound on an otherwise unbounded
 * surface — nothing else caps how much of `runs.result` reaches a chat context.
 *
 * The pointer is the RUN, not a copy of it. An earlier revision spilled the full
 * payload into a dedicated `agent_output` file so the truncated result could
 * carry an `appfile://` URI. That duplicated bytes already durable in
 * `runs.result` and already readable through `getRun`, and locating the copy BY
 * NAME opened an impersonation hole (an agent publishing a decoy under the same
 * name) that then needed its own publish-boundary refusal to close. Pointing at
 * the run removes the copy, the reserved name, the refusal, and the hole.
 */
export const RUN_RESULT_INLINE_MAX_BYTES = 32 * 1024;

const TEXT_ENCODER = new TextEncoder();
/** Non-fatal: a head cut mid-codepoint yields U+FFFD rather than throwing. */
const TEXT_DECODER = new TextDecoder();

export const RUN_AND_WAIT_TERMINAL_STATUSES = new Set<string>(terminalRunStatusValues);

export interface RunAndWaitStep {
  payload: Record<string, unknown>;
  isError?: boolean;
}

/** A published run file, projected for the tool result the model reads. */
export interface RunAndWaitFile {
  id: string;
  uri: string;
  name: string;
  mime: string;
  size: number;
}

export interface RunAndWaitLaunch {
  runId: string;
  launchRecord: Record<string, unknown>;
  preliminary: Record<string, unknown>;
  startedAtMs: number;
}

export type RunAndWaitHeaders = Headers | Record<string, string> | Array<[string, string]>;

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
 * that actor — the external MCP `run_and_wait`, `search` / `describe` (integration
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

/** The model an inline launch runs on, and its generation override. */
export interface InlineRunModel {
  modelId: string;
  generation?: ModelGenerationSettings;
}

export interface RunAndWaitClientOptions {
  origin: string;
  headers: RunAndWaitHeaders;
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
   * The model an INLINE launch runs on, and its generation override, written into
   * the `POST /api/runs/inline` body as `modelId` / `generation`. A caller option,
   * never a tool argument: the model driving `run_and_wait` cannot choose what a
   * run costs. Ignored for `kind: "agent"`, whose model is its author's (or the
   * cascade's) choice. The route judges it like any explicit `modelId`.
   */
  inlineRunModel?: InlineRunModel;
}

export interface RunAndWaitLaunchResult {
  ok: true;
  launch: RunAndWaitLaunch;
  /** HTTP status of the launch POST, for the caller's launch-outcome telemetry. */
  launchStatus: number;
}

export interface RunAndWaitFailureResult {
  ok: false;
  step: RunAndWaitStep;
}

/**
 * `asRecordOrNull`, adapted to the `undefined` this file's optional-argument
 * shapes use.
 *
 * The predicate is NOT re-implemented here: `safe-json.ts` is a
 * zero-dependency sibling in this package and already owns it. Nor is it named
 * `asRecord` any more — that name is ALSO exported by `safe-json.ts`, where it
 * returns `{}` for a non-object, i.e. a TRUTHY value. Two same-named helpers in
 * one package with opposite falsiness is a reading hazard on a file whose whole
 * job is deciding what reaches a launch body.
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

/** What `materializeInlineManifest` does, told to whoever composes an inline run. */
export const INLINE_MANIFEST_RULE =
  "For an inline `run_and_wait`, `manifest` is a PARTIAL canonical AFPS manifest: normally set only a " +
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
 * Turn the concise manifest accepted by `run_and_wait` into the one canonical
 * AFPS manifest sent to the inline-run route, as {@link INLINE_MANIFEST_RULE}
 * states. A `dependencies` or `dependencies.integrations` value that is not an
 * object is left as written, for manifest validation to refuse.
 */
function materializeInlineManifest(manifest: Record<string, unknown>): MaterializedManifest {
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
  if (!hasOwn("output")) {
    defaults.output = {
      schema: { type: "object", properties: {}, additionalProperties: true },
    };
  }

  const materialized: Record<string, unknown> = { ...defaults, ...manifest };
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
 * Every top-level argument the `run_and_wait` tool declares.
 *
 * THE reason this list exists as data: the launch body is built from an
 * ALLOWLIST, and the MCP transport does not validate tool arguments. So an
 * argument the dispatch below does not read is not "rejected", it is
 * INVISIBLE — it never reaches the route, the route cannot answer with its
 * field-precise 400, the launch 201s, and the run executes without it. The
 * model reads a normal success and reports work it did on an input the run
 * never had. That failure mode has no other place to be caught.
 *
 * Must match the MCP descriptor's `inputSchema.properties` (apps/api
 * `modules/mcp/tools.ts`), except `wait`: the MCP tool reads it and launches
 * with the other arguments, and the chat, whose wait descends from its turn
 * budget, is not offered it. The MCP module refuses any argument its schema
 * does not declare, so a name on only one side is refused on one path, never
 * dropped.
 */
const RUN_AND_WAIT_ARGUMENT_NAMES: ReadonlySet<string> = new Set([
  "kind",
  "scope",
  "name",
  "version",
  "input",
  "manifest",
  "prompt",
  "connection_overrides",
  "context_files",
]);

/**
 * Refuse any argument the tool does not declare.
 *
 * Generic on purpose: one membership test covers every near-miss
 * (`context_file`, `contextFiles`, `files`, …) rather than a hand-listed set
 * that lets the rest through to the silent drop this exists to prevent.
 */
function unknownArgumentsError(
  args: Record<string, unknown>,
): { error: string; arguments: string[] } | undefined {
  const unknown = Object.keys(args).filter(
    (k) => !RUN_AND_WAIT_ARGUMENT_NAMES.has(k) && args[k] !== undefined,
  );
  if (unknown.length === 0) return undefined;

  return {
    error:
      `Unknown argument${unknown.length > 1 ? "s" : ""} ${unknown.map((k) => `\`${k}\``).join(", ")}. ` +
      `This tool accepts only: ${[...RUN_AND_WAIT_ARGUMENT_NAMES].map((k) => `\`${k}\``).join(", ")}. ` +
      "An unrecognised argument is not applied, so it is refused here rather than ignored.",
    arguments: unknown,
  };
}

/** Why a launch was refused before dispatch: an argument absent, undeclared, or malformed. */
export type RunAndWaitArgumentCode = "missing_argument" | "unknown_argument" | "invalid_argument";

/**
 * A launch refused before dispatch: the code, the prose, the arguments at fault
 * and, when given, what they accept.
 */
function refuseArguments(
  code: RunAndWaitArgumentCode,
  error: string,
  args: readonly string[],
  accepted?: readonly string[],
): RunAndWaitFailureResult {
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
): RunAndWaitFailureResult {
  const absent = names.filter((name) => args[name] === undefined || args[name] === null);
  return absent.length > 0
    ? refuseArguments("missing_argument", error, absent)
    : refuseArguments("invalid_argument", error, names);
}

/**
 * The tool's `input` argument — the run's input values.
 *
 * Refused when present but not a plain object, for the reason
 * {@link RUN_AND_WAIT_ARGUMENT_NAMES} states: both dispatch branches guard the
 * assignment with an object test, so a JSON-encoded string or a bare array —
 * the two shapes a model actually produces, and the two the MCP transport
 * cannot reject — were dropped silently. The agent branch made it worse: with
 * `input` dropped the launch body is empty, and an empty body is sent as NO
 * body, which the route accepts as "no input". The run then executes on the
 * agent's stored defaults and answers 201.
 */
function inputArgument(args: Record<string, unknown>): {
  input?: Record<string, unknown>;
  error?: string;
} {
  const value = args.input;
  if (value === undefined || value === null) return {};
  const record = asRecordOrUndefined(value);
  if (!record) {
    return {
      error:
        "`input` must be a JSON object mapping each input field to its value " +
        '(`{"field": "value"}`)' +
        (typeof value === "string"
          ? " — pass the object itself, not a JSON-encoded string."
          : ".") +
        " Omit the argument entirely when the run needs no input.",
    };
  }
  return { input: record };
}

/**
 * The tool's file argument (fan-in by reference), checked for a shape the
 * launch body can carry.
 *
 * Any undeclared name is refused upstream by {@link unknownArgumentsError} —
 * nothing is read, canonicalized or relayed here.
 *
 * What is left is the wrong-typed value. The MCP transport does not validate
 * tool arguments, so a single URI passed bare, or a JSON-encoded array, used to
 * be dropped on the floor: the launch succeeded, the run started with nothing
 * mounted, and no layer said a file was discarded. It is refused instead — the
 * same treatment {@link connectionOverridesArgument} and {@link inputArgument}
 * give the same mistake, for the same reason.
 *
 * An empty array is not a mistake — it carries nothing to mount and forwards
 * nothing, as before.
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
function withLaunchWarnings(
  payload: Record<string, unknown>,
  launchRecord: Record<string, unknown>,
): Record<string, unknown> {
  const warnings = launchRecord.warnings;
  return { ...payload, warnings: Array.isArray(warnings) ? warnings : [] };
}

export function isRunAndWaitTerminalStatus(status: unknown): boolean {
  return typeof status === "string" && RUN_AND_WAIT_TERMINAL_STATUSES.has(status);
}

/**
 * Project a run record onto the documented run_and_wait payload —
 * `{ id, packageId, status, done, result?, error? }` (`result`/`error` only once
 * `done`). The full run resource also carries operational fields
 * (cost, token usage, timestamps) the model has no use for: the
 * chat UI already renders live progress and metrics from the run's SSE stream,
 * and a model that sees a cost or a duration tends to quote it back at the
 * user. A caller that genuinely needs the full resource reads `getRun`.
 * A key added here must be added to the API's closed `RunAndWaitResult` component too (parity test).
 */
export function projectRunAndWaitPayload(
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
  if (run?.result !== undefined && run.result !== null) payload.result = run.result;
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

/**
 * Truncate an oversized `result` on a terminal run_and_wait payload, replacing
 * it with a usable HEAD that points back at the run holding the whole thing.
 *
 * No copy is made and no pointer can be missing: the full payload is already in
 * `runs.result`, durable before this ever runs, and `getRun` returns it. That is
 * what makes truncation unconditional here — the earlier spill-file design
 * had to fall back to NOT truncating whenever its best-effort write failed,
 * which meant the guard silently stopped guarding exactly when a result was
 * large enough to be a problem.
 *
 * `result` is removed rather than shortened in place: leaving the same key with
 * a shortened value invites the model to treat it as complete. `result_head` is
 * the first {@link RUN_RESULT_INLINE_MAX_BYTES} bytes of the JSON serialization
 * — a prefix, not valid JSON — which in the median case already answers the
 * question, so only a genuinely huge result costs a read round-trip.
 */
export function truncateRunAndWaitPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (payload.result === undefined || payload.result === null) return payload;
  const bytes = serializedResultBytes(payload.result);
  if (bytes === null || bytes.length <= RUN_RESULT_INLINE_MAX_BYTES) return payload;

  const { result: _full, ...rest } = payload;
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
      `${runId ? ` (\`${runId}\`)` : ""}: call \`getRun\` to read it, and only if the ` +
      `head does not already answer the question. A deliverable meant for the user ` +
      `belongs in the run's \`outputs/\` directory, not in this payload.`,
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

function jsonHeaders(headers: RunAndWaitHeaders): Headers {
  const next = new Headers(headers);
  next.set("content-type", "application/json");
  return next;
}

function deadlineError(): Error {
  return new Error("run_and_wait deadline exceeded");
}

function isDeadlineError(err: unknown): boolean {
  return err instanceof Error && err.message === "run_and_wait deadline exceeded";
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

export async function launchRunAndWait(
  rawArgs: unknown,
  opts: RunAndWaitClientOptions,
): Promise<RunAndWaitLaunchResult | RunAndWaitFailureResult> {
  const startedAtMs = performance.now();
  const signal = opts.signal;
  throwIfAborted(signal);

  const args = asRecordOrUndefined(rawArgs) ?? {};
  const kind = asString(args.kind);
  // Launch-only: `waitForRunAndWaitCompletion` polls with `opts.headers`, so the
  // opt-in cannot leak onto a request that has no 409 to enrich.
  const headers = jsonHeaders(opts.headers);
  if (opts.connectOffers) headers.set(RUN_CONNECT_OFFERS_HEADER, "1");

  const unknownArgs = unknownArgumentsError(args);
  if (unknownArgs) {
    return refuseArguments("unknown_argument", unknownArgs.error, unknownArgs.arguments, [
      ...RUN_AND_WAIT_ARGUMENT_NAMES,
    ]);
  }

  const inputArg = inputArgument(args);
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

  let launchPath: string;
  let launchBody: Record<string, unknown> | undefined;
  const contextFiles = contextFilesArg.uris;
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
          "agent a file, pass its appfile:// URI through one of the file fields " +
          'declared in the agent\'s own input schema (`format:"uri"` + `contentMediaType`), ' +
          "via the `input` argument.",
        ["context_files"],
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
    const qs = new URLSearchParams();
    const version = asString(args.version);
    if (version) qs.set("version", version);
    // Canonical package-id path encoding (`@`/`/` stay literal) — never
    // hand-roll encodeURIComponent on the segments (see naming.ts).
    let encodedId: string;
    try {
      encodedId = encodePackageIdPath(`${scope}/${name}`);
    } catch {
      return refuseArguments(
        "invalid_argument",
        `Invalid agent reference: ${scope}/${name} (expected @scope/name).`,
        ["scope", "name"],
      );
    }
    launchPath = `/api/agents/${encodedId}/run` + (qs.size > 0 ? `?${qs.toString()}` : "");
    launchBody = {};
    if (inputArg.input) launchBody.input = inputArg.input;
    if (Object.keys(launchBody).length === 0) launchBody = undefined;
  } else if (kind === "inline") {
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
              "run_and_wait, alongside `manifest` — move it out of the manifest and retry."
          : "`prompt` is required for kind:'inline'. Pass it as a top-level argument " +
              "alongside `manifest` (not inside it).",
      );
    }
    const materialized = materializeInlineManifest(manifest);
    if (!materialized.manifest) {
      return refuseArguments("invalid_argument", materialized.error, ["manifest"]);
    }
    launchPath = "/api/runs/inline";
    launchBody = { manifest: materialized.manifest, prompt };
    if (inputArg.input) launchBody.input = inputArg.input;
    // Fan-in by reference: entries forwarded verbatim; the route resolves each
    // URI through the file ACL and declares the reserved input field itself.
    // One spelling reaches the wire because `unknownArgumentsError` accepts
    // only one — nothing is canonicalized here.
    if (contextFiles) launchBody.context_files = contextFiles;
    if (opts.inlineRunModel) {
      launchBody.modelId = opts.inlineRunModel.modelId;
      if (opts.inlineRunModel.generation) launchBody.generation = opts.inlineRunModel.generation;
    }
  } else {
    return refuseUnusable(args, ["kind"], "`kind` must be 'agent' or 'inline'.");
  }

  // Both run bodies carry the same field, so one forward covers both kinds.
  if (connectionOverrides.overrides) {
    launchBody = { ...launchBody, connection_overrides: connectionOverrides.overrides };
  }

  const launchRes = await opts.fetch(apiUrl(opts.origin, launchPath), {
    method: "POST",
    headers,
    body: launchBody ? JSON.stringify(launchBody) : undefined,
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

export async function waitForRunAndWaitCompletion(
  launch: RunAndWaitLaunch,
  opts: RunAndWaitClientOptions,
): Promise<RunAndWaitStep> {
  const signal = opts.signal;
  const maxMs = opts.maxMs ?? RUN_AND_WAIT_MAX_MS;
  const backoffMs = opts.backoffMs ?? RUN_AND_WAIT_BACKOFF_MS;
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
    if (isRunAndWaitTerminalStatus(runRecord?.status)) {
      return {
        payload: withLaunchWarnings(projectRunAndWaitPayload(runRecord, true), launch.launchRecord),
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
        ...projectRunAndWaitPayload(lastRun, false),
        id: launch.runId,
        packageId: asString(lastRun?.packageId) ?? asString(launch.launchRecord.packageId) ?? null,
        status: asString(lastRun?.status) ?? asString(launch.launchRecord.status) ?? null,
      },
      launch.launchRecord,
    ),
  };
}

export async function* runAndWaitSteps(
  rawArgs: unknown,
  opts: RunAndWaitClientOptions,
): AsyncGenerator<RunAndWaitStep> {
  const launch = await launchRunAndWait(rawArgs, opts);
  if (!launch.ok) {
    yield launch.step;
    return;
  }
  yield { payload: launch.launch.preliminary };
  yield await waitForRunAndWaitCompletion(launch.launch, opts);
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
 * below (the `run_and_wait` tool result the model reads) and the chat module's
 * run card (`module-chat/src/ui/use-run-log-stream.ts`), which reconciles its
 * log-derived file chips against this authoritative list once the run goes
 * terminal. Two hand-built copies of the query string is how one of them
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
  opts: RunAndWaitClientOptions,
): Promise<RunAndWaitFile[]> {
  try {
    const url = apiUrl(opts.origin, runProducedFilesPath(runId));
    const res = await opts.fetch(url, { method: "GET", headers: new Headers(opts.headers) });
    if (!res.ok) return [];
    const data = asRecordOrUndefined(await readJsonResponse(res))?.data;
    if (!Array.isArray(data)) return [];
    const out: RunAndWaitFile[] = [];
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
export async function enrichTerminalRunAndWaitStep(
  step: RunAndWaitStep,
  opts: RunAndWaitClientOptions,
): Promise<{ step: RunAndWaitStep; files: RunAndWaitFile[] }> {
  const runId = asString(step.payload.id);
  if (step.payload.done !== true || !runId) return { step, files: [] };
  const files = await fetchRunFiles(runId, opts);
  const payload = truncateRunAndWaitPayload(step.payload);
  return { step: { ...step, payload: files.length > 0 ? { ...payload, files } : payload }, files };
}

/** {@link runAndWaitSteps} with {@link enrichTerminalRunAndWaitStep} applied. */
export async function* runAndWaitStepsWithFiles(
  rawArgs: unknown,
  opts: RunAndWaitClientOptions,
): AsyncGenerator<RunAndWaitStep> {
  for await (const step of runAndWaitSteps(rawArgs, opts)) {
    yield (await enrichTerminalRunAndWaitStep(step, opts)).step;
  }
}
