// SPDX-License-Identifier: Apache-2.0

/**
 * What a launch asks, resolved: the parameters, for every origin of a run ({@link resolveParameters}),
 * and the whole request of a run hosted here for a caller ({@link resolveRequest}). The merge of the
 * layers is core's (`@appstrate/core/input-resolution`), shared with the CLI's local runs.
 */

import {
  isBlankMessage,
  type LaunchMessage,
  type RecordedMessage,
  type ReportedMessage,
} from "@appstrate/core/agent-message";
import { isFileUri, isUploadUri, parseFileUri } from "@appstrate/core/file-uri";
import {
  asJSONSchemaObject,
  isFileField,
  type JSONSchema7,
  type JSONSchemaObject,
} from "@appstrate/core/form";
import {
  resolveEffectiveInput,
  withoutLockedFields,
  type InputOverlay,
  type InputOverlayOrigin,
} from "@appstrate/core/input-resolution";
import { ASK_USER_TOOL_NAME, type QuestionOutcome } from "@appstrate/core/question";
import type { SchemaValidationResult } from "@appstrate/core/schema-validation";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import {
  ApiError,
  invalidRequest,
  validationFailed,
  type ValidationFieldError,
} from "../lib/errors.ts";
import type { LoadedPackage } from "../types/index.ts";
import { messageRefusal, parametersRefusal } from "./message-refusal.ts";
import type { PackageSettingsInForce } from "./package-settings.ts";
import type { ReplayedRun } from "./replayed-run.ts";
import {
  resolveRequestFiles,
  type RequestFileRef,
  type RequestFiles,
  type RunInputCaller,
} from "./request-files.ts";
import { notAwaitingAnswer } from "./run-answer.ts";
import {
  continuedTurn,
  previousContextUnavailable,
  type RunContinuation,
} from "./run-continuation.ts";
import type { FileOrigin } from "./run-launcher/types.ts";
import { openingResponse, questionOf } from "./run-question.ts";
import { validateInput } from "./schema.ts";

/** What the parameters of a launch resolve through, beside what the launch gives. */
export interface ParameterLayers {
  /** The manifest's `input.schema`; without one any value is taken, and none names a file. */
  inputSchema: unknown;
  /** The agent's settings in force; an inline run has none. */
  settings?: Pick<PackageSettingsInForce, "values" | "locked">;
  /** Fields the platform adds, under names no caller may send; the schema declares them. */
  injected?: Record<string, unknown>;
}

/** The agent at the version launched, and what its space sets. */
export interface RequestedAgent extends Omit<ParameterLayers, "inputSchema"> {
  agent: Pick<LoadedPackage, "id" | "manifest">;
}

type SchemaErrors = SchemaValidationResult["errors"];

type ResolvedParameters =
  | {
      input: Record<string, unknown>;
      /** The fields of `input` the overlay gave. */
      authoredFields: string[];
      errors?: undefined;
    }
  | { errors: SchemaErrors };

function lockedFieldError(field: string, origin: InputOverlayOrigin): ApiError {
  return new ApiError({
    status: 400,
    code: "locked_input_field",
    title: "Locked Input Field",
    detail: `Field '${field}' is locked on this agent and cannot be set at launch — remove it from the ${origin}.`,
    param: `input.${field}`,
  });
}

/**
 * The parameters a run executes with, or the errors of its schema, which each origin answers its own
 * way. A locked field in the overlay throws instead, `locked_input_field` for all. File fields are
 * not judged here: {@link collectFileRefs}.
 */
export function resolveParameters({
  inputSchema,
  settings,
  injected,
  overlay,
  replayed,
}: ParameterLayers & {
  overlay: InputOverlay;
  /** The run it replays: its input stands for the overlay's values when there are none. */
  replayed?: Pick<ReplayedRun, "input" | "authoredFields"> | undefined;
}): ResolvedParameters {
  const schema = inputSchema ? asJSONSchemaObject(inputSchema) : undefined;
  const resolve = (values: Record<string, unknown>) =>
    resolveEffectiveInput({
      schema,
      editorDefaults: settings?.values,
      lockedFields: settings?.locked,
      overlay: { ...overlay, values },
      lockedFieldError,
    });
  // A run records what its locked fields resolved to. The caller sent its id, not those values: they
  // resolve again rather than being refused.
  const again = withoutLockedFields(replayed?.input ?? {}, settings?.locked);
  const given = overlay.values ?? again;
  // A field is the caller's when they gave it another value than the one it had without them: the
  // replayed run's, whose record then holds, else the default in force.
  const untouched = resolve(again);
  const authoredFields = Object.keys(given).filter(
    (field) =>
      !Bun.deepEquals(given[field], untouched[field]) || replayed?.authoredFields.includes(field),
  );
  const input = resolve({ ...given, ...injected });
  if (schema) {
    const { valid, errors } = validateInput(input, schema);
    if (!valid) return { errors };
  }
  return { input, authoredFields };
}

/** {@link resolveParameters}' errors, as the 400 of a door that takes the parameters as `input`. */
export function inputFieldErrors(errors: SchemaErrors): ValidationFieldError[] {
  return errors.map(({ field, message }) => ({
    field: field ? `input.${field}` : "input",
    code: "invalid_input",
    title: "Invalid Input",
    message,
  }));
}

function getArrayItems(prop: JSONSchema7): JSONSchema7 | undefined {
  if (!prop.items || typeof prop.items === "boolean") return undefined;
  if (Array.isArray(prop.items)) {
    const first = prop.items[0];
    return typeof first === "object" ? first : undefined;
  }
  return prop.items;
}

function toFileRef(
  { member, ...where }: Pick<RequestFileRef, "origin" | "member" | "index">,
  value: unknown,
): RequestFileRef {
  if (isUploadUri(value)) return { ...where, member, uri: value, kind: "upload" };
  if (isFileUri(value)) return { ...where, member, uri: value, kind: "file" };
  if (typeof value === "string" && value.startsWith("data:")) {
    return { ...where, member, uri: value, kind: "data" };
  }
  throw invalidRequest(
    `Field '${member}' must be an 'upload://<id>' URI, an 'appfile://<id>' URI, or an inline ` +
      "'data:<mime>;base64,<payload>' URI",
    member,
  );
}

/** The files `input` names, in the file fields `schema` declares. Those of `injected` are its context. */
export function collectFileRefs(
  schema: JSONSchemaObject,
  input: Record<string, unknown>,
  injected: ParameterLayers["injected"] = {},
): RequestFileRef[] {
  const refs: RequestFileRef[] = [];
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    if (!isFileField(prop)) continue;
    const value = input[key];
    if (value == null) continue;
    const origin: FileOrigin = key in injected ? { kind: "context" } : { kind: "field", name: key };
    const isArrayField = prop.type === "array" || !!getArrayItems(prop);
    if (isArrayField) {
      if (!Array.isArray(value)) {
        throw invalidRequest(`Field '${key}' expected an array of upload or data URIs`, key);
      }
      value.forEach((v, index) => refs.push(toFileRef({ origin, member: key, index }, v)));
    } else {
      if (Array.isArray(value)) {
        throw invalidRequest(`Field '${key}' must be a single URI, not an array`, key);
      }
      refs.push(toFileRef({ origin, member: key }, value));
    }
  }
  return refs;
}

/**
 * The ids of the stored files a run mounts: an `appfile://` outside the file fields never is one.
 * Refuses nothing of an `input` that cleared {@link collectFileRefs}.
 */
export function collectMountedFileIds(
  inputSchema: JSONSchemaObject | undefined,
  input: unknown,
): Set<string> {
  const ids = new Set<string>();
  if (!inputSchema || input === null || typeof input !== "object" || Array.isArray(input)) {
    return ids;
  }
  for (const ref of collectFileRefs(inputSchema, input as Record<string, unknown>)) {
    if (ref.kind !== "file") continue;
    const id = parseFileUri(ref.uri);
    if (id) ids.add(id);
  }
  return ids;
}

/** `input` with, in the place of each of `refs`, the address to record of the file it became. */
function withAddresses(
  input: Record<string, unknown>,
  refs: readonly RequestFileRef[],
  files: readonly { uri: string }[],
): Record<string, unknown> {
  const recorded = { ...input };
  refs.forEach(({ member, index }, at) => {
    const { uri } = files[at]!;
    recorded[member] = index === undefined ? uri : (recorded[member] as unknown[]).with(index, uri);
  });
  return recorded;
}

/** What the caller of a launch brings its run. */
export interface LaunchRequest {
  message?: LaunchMessage | undefined;
  /** What was said before, as the application that launches it reports it, oldest first. */
  reportedHistory?: readonly ReportedMessage[] | undefined;
  input: Record<string, unknown> | undefined;
  /** The run it replays, whose message and input each stand for the one that is not sent. */
  replayed?:
    Pick<ReplayedRun, "message" | "messageAuthored" | "input" | "authoredFields"> | undefined;
  /** The person launches it from the dashboard: what is theirs in it is recorded. */
  fromDashboard?: boolean;
  /** The conversation the run joins: it is given its files back. */
  continuation?: RunContinuation | undefined;
  /**
   * How it answers the run it continues, which asked. A reply stands for an input; without one, the
   * input is the answer.
   */
  answer?: QuestionOutcome | undefined;
  /** The results it brings of the calls the run it continues handed over. */
  openingEntries?: readonly TranscriptEntryBody[] | undefined;
}

/**
 * What a launch is, told by what it brings and never by its caller. An `answer` is a reply or results
 * alone: it takes no parameters. All the rest is a `request`, whose parameters are judged in full. A
 * replay is the one or the other, made again.
 */
type Intention = "request" | "answer";

function intentionOf({ input, replayed, answer, openingEntries }: LaunchRequest): Intention {
  const replies = answer !== undefined && !("in_message" in answer);
  const answers = replies || !!openingEntries?.length;
  return answers && input === undefined && !replayed?.input ? "answer" : "request";
}

function messageOf({ message, replayed, fromDashboard }: LaunchRequest) {
  if (message && !isBlankMessage(message)) {
    return { text: message.text ?? "", files: message.files ?? [], authored: !!fromDashboard };
  }
  if (!replayed?.message) return undefined;
  const { text, files } = replayed.message;
  // To launch is not to write.
  return { text, files: files.map(({ uri }) => uri), authored: replayed.messageAuthored };
}

const attachmentRef = (uri: string, index: number): RequestFileRef =>
  toFileRef({ origin: { kind: "message" }, member: "message.files", index }, uri);

/** What the run opens on for the question of the run it continues, if that one waits for an answer. */
async function responseTo(
  orgId: string,
  { continuation, answer }: LaunchRequest,
  intention: Intention,
): Promise<TranscriptEntryBody | undefined> {
  if (!continuation) return undefined;
  const { runId: id, status } = continuedTurn(continuation);
  if (status !== "input_required") {
    if (answer) throw notAwaitingAnswer({ id, status });
    return undefined;
  }
  const question = await questionOf({ orgId }, id);
  if (!question) {
    if (answer) throw previousContextUnavailable(id);
    return undefined;
  }
  if (intention === "answer" && (!answer || "in_message" in answer)) {
    throw invalidRequest(
      `Run '${id}' also asked a question, which the results do not answer: send the output of its \`${ASK_USER_TOOL_NAME}\` call with them, or a message.`,
      "input",
    );
  }
  return openingResponse(question, answer);
}

/** A request resolved: all that the record of its run and the task written for the model hold of it. */
export interface ResolvedRequest
  extends RequestFiles, Pick<LaunchRequest, "continuation" | "answer"> {
  message: RecordedMessage | null;
  /** The person the run acts for wrote it from the dashboard; `null` without a message. */
  messageAuthored: boolean | null;
  /** `null`: none was reported. */
  reportedHistory: readonly ReportedMessage[] | null;
  /** Its parameters, each file under the address to record; `undefined` when there are none. */
  input: Record<string, unknown> | undefined;
  /** The fields of `input` the person gave (`runs.authored_fields`); `null` = not recorded. */
  authoredFields: string[] | null;
  /** What the run opens on before its task: the results, then the response to the question. */
  openingEntries: TranscriptEntryBody[];
}

/**
 * Resolve what `request` brings run `runId`, its files streamed into the run's storage. The message
 * and the parameters are judged apart, before any file is read; a refusal leaves nothing behind.
 */
export async function resolveRequest(
  caller: RunInputCaller,
  request: LaunchRequest,
  runId: string,
  requested: RequestedAgent,
): Promise<ResolvedRequest> {
  const { input, replayed, fromDashboard, continuation, answer } = request;
  const { reportedHistory: history = [], openingEntries = [] } = request;
  const intention = intentionOf(request);
  const response = await responseTo(caller.orgId, request, intention);

  const message = messageOf(request);
  const newRequest = intention === "request";
  const refusal =
    messageRefusal(requested, { message, history, newRequest }) ??
    (message && newRequest ? parametersRefusal(requested, { sendsParameters: true }) : null);
  if (refusal) throw refusal;

  const { agent, ...layers } = requested;
  const inputSchema = agent.manifest.input?.schema;
  const overlay: InputOverlay = { origin: "input", values: input };
  const parameters =
    intention === "answer"
      ? { input: {}, authoredFields: [] }
      : resolveParameters({ ...layers, inputSchema, overlay, replayed });
  if (parameters.errors) throw validationFailed(inputFieldErrors(parameters.errors));

  const fieldRefs = inputSchema
    ? collectFileRefs(asJSONSchemaObject(inputSchema), parameters.input, layers.injected)
    : [];
  const attachmentRefs = (message?.files ?? []).map(attachmentRef);
  const { recorded, ...files } = await resolveRequestFiles(
    caller,
    runId,
    [...fieldRefs, ...attachmentRefs],
    { isReplay: replayed !== undefined, continuation },
  );
  const recordedInput = withAddresses(parameters.input, fieldRefs, recorded);
  return {
    ...files,
    message: message ? { text: message.text, files: recorded.slice(fieldRefs.length) } : null,
    messageAuthored: message?.authored ?? null,
    reportedHistory: history.length > 0 ? history : null,
    // `{}` says no more than no input at all: one form for both in the record.
    input: Object.keys(recordedInput).length > 0 ? recordedInput : undefined,
    authoredFields: fromDashboard ? parameters.authoredFields : null,
    continuation,
    answer,
    openingEntries: response ? [...openingEntries, response] : [...openingEntries],
  };
}
