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
  missingRequiredFields,
  resolveEffectiveInput,
  withoutLockedFields,
  type InputOverlay,
  type InputOverlayOrigin,
} from "@appstrate/core/input-resolution";
import type { QuestionOutcome } from "@appstrate/core/question";
import type { SchemaValidationResult } from "@appstrate/core/schema-validation";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import {
  ApiError,
  invalidRequest,
  validationFailed,
  type ValidationFieldError,
} from "../lib/errors.ts";
import type { LoadedPackage } from "../types/index.ts";
import { isInlineShadowPackageId } from "./inline-shadow-package.ts";
import { answerRequired, messageRefusal, type DoorLimits } from "./message-refusal.ts";
import type { PackageSettingsInForce } from "./package-settings.ts";
import type { ReplayedRun } from "./replayed-run.ts";
import {
  paramOf,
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

/** An error for each required file field of `schema` left without a file. */
function missingFiles(
  schema: JSONSchemaObject,
  input: Record<string, unknown>,
  continuesRun: boolean,
): SchemaErrors {
  const resolved = { schema, locked_fields: [], in_force: { values: input, sources: {} } };
  return missingRequiredFields(resolved, { continuesRun })
    .open.filter((field) => isFileField(schema.properties?.[field]))
    .map((field) => ({ field, message: `Field '${field}' takes a file, and none is given` }));
}

/**
 * The parameters a run executes with, or the errors of its schema, which each origin answers its own
 * way. A locked field in the overlay throws instead, `locked_input_field` for all. What a file field
 * names is not judged here: {@link collectFileRefs}.
 */
export function resolveParameters({
  inputSchema,
  settings,
  overlay,
  replayed,
  continuesRun,
}: ParameterLayers & {
  overlay: InputOverlay;
  /** The launch goes on with a run, whose files the agent is given back. */
  continuesRun: boolean;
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
  const input = resolve(given);
  if (schema) {
    const errors = [
      ...validateInput(input, schema).errors,
      ...missingFiles(schema, input, continuesRun),
    ];
    if (errors.length > 0) return { errors };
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

function toFileRef<Origin extends FileOrigin>(
  where: Pick<RequestFileRef<Origin>, "origin" | "index">,
  value: unknown,
): RequestFileRef<Origin> {
  if (isUploadUri(value)) return { ...where, uri: value, kind: "upload" };
  if (isFileUri(value)) return { ...where, uri: value, kind: "file" };
  if (typeof value === "string" && value.startsWith("data:")) {
    return { ...where, uri: value, kind: "data" };
  }
  const param = paramOf(where.origin);
  throw invalidRequest(
    `Field '${param}' must be an 'upload://<id>' URI, an 'appfile://<id>' URI, or an inline ` +
      "'data:<mime>;base64,<payload>' URI",
    param,
  );
}

type FieldFileRef = RequestFileRef<Extract<FileOrigin, { kind: "field" }>>;

/** The files `input` names, in the file fields `schema` declares. */
export function collectFileRefs(
  schema: JSONSchemaObject,
  input: Record<string, unknown>,
): FieldFileRef[] {
  const refs: FieldFileRef[] = [];
  for (const [name, prop] of Object.entries(schema.properties ?? {})) {
    if (!isFileField(prop)) continue;
    const value = input[name];
    if (value == null) continue;
    const origin = { kind: "field", name } as const;
    const param = paramOf(origin);
    const isArrayField = prop.type === "array" || !!getArrayItems(prop);
    if (isArrayField) {
      if (!Array.isArray(value)) {
        throw invalidRequest(`Field '${param}' expected an array of upload or data URIs`, param);
      }
      value.forEach((v, index) => refs.push(toFileRef({ origin, index }, v)));
    } else {
      if (Array.isArray(value)) {
        throw invalidRequest(`Field '${param}' must be a single URI, not an array`, param);
      }
      refs.push(toFileRef({ origin }, value));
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
  refs: readonly FieldFileRef[],
  files: readonly { uri: string }[],
): Record<string, unknown> {
  const recorded = { ...input };
  refs.forEach(({ origin: { name }, index }, at) => {
    const { uri } = files[at]!;
    recorded[name] = index === undefined ? uri : (recorded[name] as unknown[]).with(index, uri);
  });
  return recorded;
}

/** What the caller of a launch brings its run. */
export interface LaunchRequest extends DoorLimits {
  message?: LaunchMessage | undefined;
  /** What was said before, as the application that launches it reports it, oldest first. */
  reportedHistory?: readonly ReportedMessage[] | undefined;
  input: Record<string, unknown> | undefined;
  /** The `appfile://` addresses of the files an inline run is given for context, once each. */
  contextFiles?: readonly string[] | undefined;
  /** The run it replays, whose message, history and input each stand for the one that is not sent. */
  replayed?:
    | Pick<
        ReplayedRun,
        "message" | "messageAuthored" | "reportedHistory" | "input" | "authoredFields"
      >
    | undefined;
  /** The person launches it from the dashboard: what is theirs in it is recorded. */
  fromDashboard?: boolean;
  /** The conversation the run joins: it is given its files back. */
  continuation?: RunContinuation | undefined;
  /**
   * How it answers the run it continues, which asked. Without it, its message is the answer, or the
   * prompt of an inline run.
   */
  answer?: QuestionOutcome | undefined;
  /** The results it brings of the calls the run it continues handed over. */
  openingEntries?: readonly TranscriptEntryBody[] | undefined;
}

/** The message a caller sends: a blank one is none. */
export const sentMessage = (message: LaunchMessage | undefined): LaunchMessage | undefined =>
  message && !isBlankMessage(message) ? message : undefined;

function messageOf({ message, replayed, fromDashboard }: LaunchRequest) {
  const sent = sentMessage(message);
  if (sent) return { text: sent.text ?? "", files: sent.files ?? [], authored: !!fromDashboard };
  if (!replayed?.message) return undefined;
  const { text, files } = replayed.message;
  // To launch is not to write.
  return { text, files: files.map(({ uri }) => uri), authored: replayed.messageAuthored };
}

/** The files that come beside the parameters, in the order of `uris`. */
const refsOf = (kind: "message" | "context", uris: readonly string[] = []): RequestFileRef[] =>
  uris.map((uri, index) => toFileRef({ origin: { kind }, index }, uri));

/**
 * Whether a launch answers the run it continues or makes a new request, told by what that run waits
 * for and never by the caller; `response`: what it opens on for the question that run asked. Refuses
 * one that leaves a question unanswered.
 */
async function answerOf(
  orgId: string,
  requested: RequestedAgent,
  { continuation, answer, openingEntries }: LaunchRequest,
  hasMessage: boolean,
): Promise<{ answers: boolean; response?: TranscriptEntryBody }> {
  if (!continuation) return { answers: false };
  const { runId: id, status } = continuedTurn(continuation);
  if (status !== "input_required") {
    if (answer) throw notAwaitingAnswer({ id, status });
    return { answers: !!openingEntries?.length };
  }
  // The prompt of an inline run says something.
  if (!answer && !hasMessage && !isInlineShadowPackageId(requested.agent.id)) {
    throw answerRequired(requested, id);
  }
  const question = await questionOf({ orgId }, id);
  if (!question) throw previousContextUnavailable(id);
  return { answers: true, response: openingResponse(question, answer) };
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
  /** The addresses of the files it is given for context; `null`: none. */
  contextFiles: readonly string[] | null;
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
  const {
    input,
    contextFiles = [],
    replayed,
    fromDashboard,
    continuation,
    answer,
    openingEntries = [],
  } = request;
  const history = request.reportedHistory ?? replayed?.reportedHistory ?? [];
  const message = messageOf(request);
  const { answers, response } = await answerOf(caller.orgId, requested, request, !!message);
  const continuesRun = continuation !== undefined;
  const refusal = messageRefusal(requested, {
    message,
    history,
    input,
    newRequest: !answers,
    continuesRun,
    sendsFiles: request.sendsFiles,
    sendsParameters: request.sendsParameters,
  });
  if (refusal) throw refusal;

  const { agent, ...layers } = requested;
  const inputSchema = agent.manifest.input?.schema;
  const overlay: InputOverlay = { origin: "input", values: input };
  const parameters: ResolvedParameters = answers
    ? // None of its own; run again, those its record holds, as they are.
      {
        input: replayed?.input ?? {},
        authoredFields: [...(replayed?.authoredFields ?? [])],
      }
    : resolveParameters({ ...layers, inputSchema, overlay, replayed, continuesRun });
  if (parameters.errors) throw validationFailed(inputFieldErrors(parameters.errors));

  const fieldRefs = inputSchema
    ? collectFileRefs(asJSONSchemaObject(inputSchema), parameters.input)
    : [];
  const attachmentRefs = refsOf("message", message?.files);
  const contextRefs = refsOf("context", contextFiles);
  const { recorded, ...files } = await resolveRequestFiles(
    caller,
    runId,
    [...fieldRefs, ...attachmentRefs, ...contextRefs],
    { isReplay: replayed !== undefined, continuation },
  );
  const recordedInput = withAddresses(parameters.input, fieldRefs, recorded);
  const attached = recorded.slice(fieldRefs.length, fieldRefs.length + attachmentRefs.length);
  return {
    ...files,
    message: message ? { text: message.text, files: attached } : null,
    messageAuthored: message?.authored ?? null,
    reportedHistory: history.length > 0 ? history : null,
    // `{}` says no more than no input at all: one form for both in the record.
    input: Object.keys(recordedInput).length > 0 ? recordedInput : undefined,
    authoredFields: fromDashboard ? parameters.authoredFields : null,
    // Stored files alone: their addresses are recorded as they were given.
    contextFiles: contextFiles.length > 0 ? contextFiles : null,
    continuation,
    answer,
    openingEntries: response ? [...openingEntries, response] : [...openingEntries],
  };
}
