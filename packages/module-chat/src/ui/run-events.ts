// SPDX-License-Identifier: Apache-2.0

/**
 * Pure (React-free, unit-testable) helpers for a run the conversation launched.
 *
 * When the assistant launches a run — via `invoke_operation(runAgent|runInline)`
 * or the bundled `run_and_wait` tool — the result carries the created run's
 * `id`. The chat reads the run resource once, then follows the run's status over
 * its SSE stream (`GET /api/realtime/runs/:id`), and reads what it produced once
 * it ends. These helpers parse those sources so the React layer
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
import type { RunStatus } from "@appstrate/core/run-status";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { fileUri, isFileProducedByRun, parseFileUri } from "@appstrate/core/file-uri";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { realtimeRunsUrl } from "@appstrate/core/realtime-url";
import { parseSseJsonData } from "@appstrate/core/sse";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { unwrapMcpResult } from "@appstrate/core/mcp-result";

/**
 * Whether `useRunStatus` should open the live SSE tail for a run.
 *
 * A line mounted with a TERMINAL `initialStatus` (a `run_and_wait` result, or a
 * reopened conversation whose launch call carries the final status) has nothing
 * to tail: the run will never emit another `run_update`, and a stream would
 * only cost a connection and a duplicate `/api/files` read on the snapshot frame. Without a tail
 * the one-shot `/api/runs/:id` read fires the produced-file read instead (it handles
 * `!willTail && terminal`).
 *
 * `hasSseContext` is "an SSE URL could be built" (the org and space are known).
 */
export function shouldOpenLiveTail(args: {
  initialStatus: string | null | undefined;
  hasSseContext: boolean;
}): boolean {
  return args.hasSseContext && !isTerminalRunStatus(args.initialStatus);
}

/**
 * i18n key for the settled state a terminal run's line shows instead of its last
 * log. A KEY, not a sentence: this module ships no literal user-facing text —
 * the line resolves it through the host translator (same pattern as the web
 * shell's `artifactFailureCodeKey`). An unknown/absent status falls back to the
 * generic "finished" key, so a new status can never render a raw key.
 */
export function runStatusLineKey(status: RunStatus | undefined): string {
  switch (status) {
    case "success":
    case "failed":
    case "timeout":
    case "cancelled":
      return `run.status.${status}`;
    default:
      return "run.status.done";
  }
}

/**
 * The message a terminal run's line shows under it, its outcome's label on the line: the run's own error
 * (`runs.error`), for a run that failed or timed out with one. Not for a cancellation, whose
 * label already says it all.
 */
export function runFailureMessage(
  status: RunStatus | undefined,
  error: string | undefined,
): string | undefined {
  return (status === "failed" || status === "timeout") && error ? error : undefined;
}

/**
 * A run's outcome as its line reads it, the thread's line and the panel's Runs tab alike: starting,
 * then running, while it goes; once terminal, its own failure message, else its status's label.
 */
export function runOutcomeText(
  status: RunStatus | undefined,
  error: string | undefined,
  t: (key: string) => string,
): string {
  if (!isTerminalRunStatus(status)) return t(status === "running" ? "run.running" : "run.starting");
  return runFailureMessage(status, error) ?? t(runStatusLineKey(status));
}

/** Minimal `run_update` SSE frame — only the lifecycle fields the panel reads. */
const runUpdateLiteSchema = z.object({
  id: z.string().optional(),
  status: z.string(),
  packageId: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  duration: z.number().nullable().optional(),
});
type RunUpdateLite = z.infer<typeof runUpdateLiteSchema>;

/** The same subset from `GET /api/runs/:id`, its snake_case timestamp mapped onto the frame's. */
const runResourceLiteSchema = runUpdateLiteSchema
  .omit({ startedAt: true })
  .extend({ started_at: z.string().nullable().optional() })
  .transform(({ started_at, ...rest }): RunUpdateLite => ({ ...rest, startedAt: started_at }));

/** Parse one SSE `run_update` frame's `data` string, or undefined. */
export function parseRunUpdateFrame(raw: string): RunUpdateLite | undefined {
  const parsed = runUpdateLiteSchema.safeParse(parseSseJsonData(raw));
  return parsed.success ? parsed.data : undefined;
}

/**
 * Parse a `GET /api/runs/:id` run resource down to the same lifecycle subset as
 * a `run_update` frame (the resource is a superset — extra fields are dropped).
 * Used to seed the run line's status immediately on a mid-run reload, instead of waiting
 * for the SSE snapshot: the persisted `run_and_wait` result only carries the
 * transient launch status (`pending`), so without this the line would read
 * "Lancement" for an already-running run until the first live frame arrives.
 */
export function parseRunResource(body: unknown): RunUpdateLite | undefined {
  const parsed = runResourceLiteSchema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Build the per-run SSE URL. Returns `undefined` when org/space context is
 * missing (the caller then renders the line without live progress). Only the
 * channel the line reads is declared.
 */
export function buildRunSseUrl(args: {
  runId: string;
  orgId: string | undefined;
  spaceId: string | undefined;
  /** Role preview, if the host is under one. Realtime routes REFUSE the header. */
  viewAs?: string | undefined;
}): string | undefined {
  const { runId, orgId, spaceId, viewAs } = args;
  if (!orgId || !spaceId) return undefined;
  return realtimeRunsUrl({
    orgId,
    spaceId,
    runId,
    channels: ["run_update"],
    viewAs,
  });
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
 * The published file list of a persisted `run_and_wait` result. The tool
 * writes it under `files`, and that is the only key read.
 */
function rawFileList(record: Record<string, unknown> | null | undefined): unknown[] | undefined {
  const value = record?.files;
  return Array.isArray(value) ? value : undefined;
}

/**
 * Read files from a persisted run_and_wait result or the body of an invoke envelope.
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

/**
 * One page of `GET /api/files?runId=…&purpose=agent_output`, narrowed to what
 * this run PRODUCED.
 */
interface ProducedFileList {
  /** The rows on this page that this run produced. */
  files: ChatRunFile[];
  /**
   * The server holds rows beyond this page (`hasMore` on the list envelope).
   * The route clamps `limit` to 100 and exposes no cursor field — paging is
   * `startingAfter=<last id>` — so a run that produced more than 100 files is
   * silently truncated here unless the caller says so. A display concern
   * only — do not build a pager for it.
   */
  hasMore: boolean;
}

/**
 * The run's produced files, read from `GET /api/files?runId=…` — the same
 * endpoint (and the same predicate) the run page's Outcome pane uses. This is
 * the AUTHORITATIVE set.
 *
 * Returns `undefined` — NOT an empty page — when `payload` is not a list
 * envelope at all (an error body, a truncated response, anything unparseable):
 * an envelope listing zero rows is a run that produced nothing, a body that is
 * not an envelope is no answer at all.
 *
 * Which rows count is `isFileProducedByRun` (`@appstrate/core/file-uri`), the
 * one predicate the run page's Outcome pane and the server-side
 * `run_and_wait` payload also read — a package may not import from
 * `apps/web`, but all three can import core.
 */
export function producedFilesFromFileList(
  payload: unknown,
  runId: string,
): ProducedFileList | undefined {
  const envelope = asRecordOrNull(payload);
  const rows = envelope?.data;
  if (!Array.isArray(rows)) return undefined;
  const out: ChatRunFile[] = [];
  for (const row of rows) {
    const r = asRecordOrNull(row);
    if (!r) continue;
    if (!isFileProducedByRun(r, runId)) continue;
    const file = asChatRunFile(r);
    if (file) out.push(file);
  }
  return { files: out, hasMore: envelope?.hasMore === true };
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
