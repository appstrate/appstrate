// SPDX-License-Identifier: Apache-2.0

/**
 * Pure (React-free, unit-testable) helpers for a run the conversation launched.
 *
 * When the assistant launches a run — via `invoke_operation(runAgent|runInline|answerRun)`
 * or the bundled `start_run` tool — the result carries the created run's
 * `id`. The chat reads the run resource, follows the run's status over the
 * organization stream the host holds (`ChatTransport.followRuns`), and reads what
 * it produced once it ends. These helpers parse those sources so the React layer
 * (`use-run-status.ts`) stays a thin shell; the run's transcript is the shared
 * renderer's (`useRunTranscript`).
 *
 * The schemas here are deliberately a MINIMAL local subset of the canonical
 * `@appstrate/shared-types` realtime schemas: we only need a handful of
 * fields, so we redeclare them and stay decoupled from the API wire module.
 * Field names match each wire shape exactly so a server payload validates
 * unchanged.
 */

import { z } from "zod";
import type { ChatRequest } from "./runtime-context.ts";
import { runStatusValues, type RunStatus } from "@appstrate/core/run-status";
import { fileUri, isFileProducedByRun, parseFileUri } from "@appstrate/core/file-uri";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { unwrapMcpResult } from "@appstrate/core/mcp-result";
import { askedQuestions, type AskedQuestion } from "@appstrate/core/question";
import type { RunFacts } from "@appstrate/ui/transcript/nested-run-host";

/**
 * What the chat reads of a run, from the host's `run_update` frames and from its row, which alone
 * carries the name and the counts. `undefined`: not said; `null`: none, or not recorded.
 */
export interface RunUpdate {
  id: string;
  status: RunStatus;
  packageId?: string | null | undefined;
  agentName?: string | null | undefined;
  duration?: number | null | undefined;
  /** The root of its tree, on a frame; `null` on a root. */
  rootRunId?: string | null | undefined;
  toolCalls?: number | null | undefined;
  subRuns?: { total: number; active: number; failed: number } | null | undefined;
  /** The run it continues. */
  previousRunId?: string | null | undefined;
  /** Whether what it asked was answered, by a run the reader may not read included. */
  answered?: boolean | undefined;
}

const runResourceSchema = z
  .object({
    id: z.string(),
    status: z.enum(runStatusValues),
    packageId: z.string().nullable().optional(),
    agent_name: z.string().nullable().optional(),
    duration: z.number().nullable().optional(),
    tool_call_count: z.number().nullable().optional(),
    sub_runs: z
      .object({ total: z.number(), active: z.number(), failed: z.number() })
      .nullable()
      .optional(),
    previous_response_id: z.string().nullable().optional(),
    answered: z.boolean().optional(),
  })
  .transform(
    ({ agent_name, tool_call_count, sub_runs, previous_response_id, ...rest }): RunUpdate => ({
      ...rest,
      agentName: agent_name,
      toolCalls: tool_call_count,
      subRuns: sub_runs,
      previousRunId: previous_response_id,
    }),
  );

const runPageSchema = z.object({ data: z.array(runResourceSchema), hasMore: z.boolean() });

/** The lifecycle subset of each run of a run list's page; throws when it is not one. */
export function parseRunPage(body: unknown): z.infer<typeof runPageSchema> {
  return runPageSchema.parse(body);
}

export function runFactsOf({
  status,
  agentName,
  duration,
  toolCalls,
  subRuns,
  answered,
}: RunUpdate): RunFacts {
  return {
    status,
    name: agentName ?? null,
    duration: duration ?? null,
    toolCalls: toolCalls ?? null,
    subRuns: subRuns ?? null,
    answered: answered ?? false,
  };
}

/** Read the scoping context out of the chat host's forwarded headers (case-tolerant). */
export function orgSpaceFromHeaders(headers: Record<string, string> | undefined): {
  orgId: string | undefined;
  spaceId: string | undefined;
  viewAs: string | undefined;
} {
  const h = new Headers(headers);
  return {
    orgId: h.get("X-Org-Id") ?? undefined,
    spaceId: h.get("X-Space-Id") ?? undefined,
    viewAs: h.get(VIEW_AS_HEADER) ?? undefined,
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * A file surfaced under a run's line: the stable id + uri (for chaining) plus a
 * display name. `mime`/`size` are optional (absent from some results).
 */
export interface ChatRunFile {
  id: string;
  uri: string;
  name: string;
  mime?: string;
  size?: number;
}

/**
 * Display name AND download filename for a file that carries none. The sink
 * writes `name: null` whenever the emitter omitted it
 * (`appstrate-event-sink.ts` → `file.published`), so a nameless frame is
 * reachable, not hypothetical. Dropping such a frame would hide a file the run
 * produced. A chip with a generic label still opens, still downloads, and — once
 * the run is terminal — is relabelled by the authoritative `/api/files` read.
 *
 * Attachments, run results and the model-facing file reference use the same fallback.
 *
 * NOT translated, deliberately, and that is load-bearing at
 * `fileActivation`: this same string becomes the name the browser saves the
 * download under, so a localized value would save the file as
 * «Fichier sans nom» for one reader and something else for the next. The chip
 * LABEL is a different question and gets `t("file.previewOf")`
 * with the translated `file.unnamed` placeholder inside it; `file.unnamed`
 * ("ce fichier") is a sentence fragment for that interpolation, not a name a
 * chip can wear on its own.
 */
export const UNNAMED_FILE = "file";

function asChatRunFile(raw: unknown): ChatRunFile | undefined {
  const r = asRecordOrNull(raw);
  if (!r) return undefined;
  const id = nonEmptyString(r.id);
  const uri = nonEmptyString(r.uri) ?? (id ? fileUri(id) : undefined);
  const name = nonEmptyString(r.name) ?? UNNAMED_FILE;
  if (!id || !uri) return undefined;
  const file: ChatRunFile = { id, uri, name };
  const mime = nonEmptyString(r.mime);
  if (mime) file.mime = mime;
  if (typeof r.size === "number") file.size = r.size;
  return file;
}

/**
 * The published file list of a persisted `start_run` result. The tool
 * writes it under `files`, and that is the only key read.
 */
function rawFileList(record: Record<string, unknown> | null | undefined): unknown[] | undefined {
  const value = record?.files;
  return Array.isArray(value) ? value : undefined;
}

/**
 * Read files from a persisted start_run result or the body of an invoke envelope.
 * An empty list means the run produced no files.
 */
export function extractRunFiles(result: unknown): ChatRunFile[] {
  const unwrapped = asRecordOrNull(unwrapMcpResult(result));
  if (!unwrapped) return [];
  const raw = rawFileList(unwrapped) ?? rawFileList(asRecordOrNull(unwrapped.body)) ?? [];
  const out: ChatRunFile[] = [];
  for (const item of raw) {
    const file = asChatRunFile(item);
    if (file) out.push(file);
  }
  return out;
}

/** What the platform showed the person of a run, as its agent wrote it. */
interface ShownRun {
  answer: string | null;
  /** What the agent asks them, and the run that asks. */
  question: { runId: string; questions: AskedQuestion[] } | null;
}

const NOTHING_SHOWN: ShownRun = { answer: null, question: null };

/** A stored response never changes: its content is read once. */
const shownRuns = new WeakMap<object, ShownRun>();

/**
 * What the run of a launch's stored response tells the person itself. The platform alone decides it:
 * `shownToUser`, beside the response's content; without it, the agent answered or asked the assistant.
 * Never a blank answer: a frame is not drawn around nothing.
 */
export function shownRunOf(response: unknown): ShownRun {
  const stored = asRecordOrNull(response);
  if (stored?.shownToUser !== true) return NOTHING_SHOWN;
  let shown = shownRuns.get(stored);
  if (!shown) {
    const run = asRecordOrNull(unwrapMcpResult(stored));
    const message = asRecordOrNull(run?.result)?.message;
    const questions = askedQuestions(run?.question);
    const asks = run?.status === "input_required" && questions.length > 0;
    shown = {
      answer: typeof message === "string" && message.trim() ? message : null,
      question: asks && typeof run.id === "string" ? { runId: run.id, questions } : null,
    };
    shownRuns.set(stored, shown);
  }
  return shown;
}

const filePageSchema = z.object({
  data: z.array(z.looseObject({ id: z.string() })),
  hasMore: z.boolean(),
});

/**
 * A page of a file list; throws when it is not one. An empty page is runs that produced nothing, a
 * body that is not a page is no answer at all.
 */
export function parseFilePage(body: unknown): z.infer<typeof filePageSchema> {
  return filePageSchema.parse(body);
}

/**
 * The files run `runId` PRODUCED, among the rows a `runId` filter lists: the authoritative set.
 * Which rows count is `isFileProducedByRun` (`@appstrate/core/file-uri`), the one predicate the run
 * page's Outcome pane and the server-side `start_run` payload also read: a package may not import
 * from `apps/web`, but all three can import core.
 */
export function producedFilesOf(rows: readonly unknown[], runId: string): ChatRunFile[] {
  return rows.flatMap((row) => {
    const file = isFileProducedByRun(asRecordOrNull(row) ?? {}, runId) && asChatRunFile(row);
    return file ? [file] : [];
  });
}

/**
 * Merge two regular file lists, deduping by id while letting newer display
 * metadata win. Every produced file is the same kind of thing — there is no
 * featured/secondary distinction to project.
 */
export function mergeRunFiles(a: readonly ChatRunFile[], b: readonly ChatRunFile[]): ChatRunFile[] {
  const byId = new Map<string, ChatRunFile>();
  for (const file of [...a, ...b]) {
    const previous = byId.get(file.id);
    byId.set(file.id, previous ? { ...previous, ...file } : file);
  }
  return [...byId.values()];
}

/**
 * An attachment's resolved content: a downloadable stored file, or an inert
 * placeholder.
 *
 * A user message's `file` parts are its `attachments` (`chat-thread.ts`): the URI is on the
 * attachment's first content part (the `image` field for an image part, `data` for a file
 * part). Only an `appfile://` URI is downloadable: the content route serves stored files. A
 * just-sent `upload://` URI (materialized to `appfile://` only in the stored entry) resolves
 * through `resolvedUploads` once the send's `202` named its file; until then, or for anything
 * unparseable, it is inert — the raw
 * URI is carried along so the renderer can still resolve a local preview for it
 * (the staged-image cache is keyed by `upload://` URI).
 */
type ResolvedAttachment =
  { kind: "file"; id: string; spaceId?: string } | { kind: "inert"; uri?: string };

/** Minimal structural view of an assistant-ui attachment content part. */
interface AttachmentContentPart {
  type: string;
  image?: string;
  data?: string;
  /** The stored file's space, when its entry named it (`chat-thread.ts`). */
  spaceId?: string;
}

export function resolveAttachmentContent(
  content: readonly AttachmentContentPart[] | undefined,
  resolvedUploads: ReadonlyMap<string, { id: string; spaceId: string }> = new Map(),
): ResolvedAttachment {
  const part = content?.[0];
  const uri = part?.type === "image" ? part.image : part?.type === "file" ? part.data : undefined;
  if (typeof uri !== "string") return { kind: "inert" };
  const id = parseFileUri(uri);
  if (id) return { kind: "file", id, ...(part?.spaceId ? { spaceId: part.spaceId } : {}) };
  const uploaded = resolvedUploads.get(uri);
  return uploaded ? { kind: "file", ...uploaded } : { kind: "inert", uri };
}

/**
 * `request` asking in `spaceId`: the run a conversation launched is read in the space
 * its call named, not in the working space the host's headers carry. Unchanged without a space.
 */
export function requestInSpace(request: ChatRequest, spaceId: string | undefined): ChatRequest {
  if (!spaceId) return request;
  return (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set("X-Space-Id", spaceId);
    return request(path, { ...init, headers });
  };
}
