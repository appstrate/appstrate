// SPDX-License-Identifier: Apache-2.0

/**
 * The files of a launch: those its request names, then those of the earlier turns it continues, each
 * checked for the caller and streamed into the run's workspace storage. A request names a file by:
 *
 *  - `upload://upl_xxx`, staged just before: recorded under the `appfile://` address of the durable
 *    file it becomes, so that a replay does not depend on the upload;
 *  - `appfile://file_xxx`, a stored file its caller may read: recorded as it is;
 *  - `data:<mime>;name=<filename>;base64,<payload>` (RFC 2397), for a client that sends JSON alone:
 *    recorded without its payload.
 */

import type { Context } from "hono";
import { fileTypeFromBuffer, fileTypeStream } from "file-type";
import type { LeftOutFile } from "@appstrate/afps-runtime/bundle";
import type { RecordedMessageFile } from "@appstrate/core/agent-message";
import {
  fileUri,
  parseFileUri,
  strippedDataUri,
  strippedDataUriName,
} from "@appstrate/core/file-uri";
import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import { extensionForMime } from "@appstrate/core/naming";
import { prefixedId } from "@appstrate/db/ids";
import { getEnv } from "@appstrate/env";
import type { AppEnv } from "../types/index.ts";
import { getActor, type Actor } from "../lib/actor.ts";
import {
  ApiError,
  conflict,
  fileCountExceeded,
  invalidRequest,
  notFound,
  payloadTooLarge,
} from "../lib/errors.ts";
import { requestFileAccess } from "../lib/file-access.ts";
import { giveBackFiles } from "./conversation-files.ts";
import {
  assertWithinFileLimits,
  resolveFilesAcrossSpaces,
  type PendingUploadMaterialization,
  type ResolvedFile,
} from "./files.ts";
import {
  normalizeMime,
  shouldEnforceSniffedMime,
  sniffedMimeMatchesDeclared,
} from "./mime-policy.ts";
import type { RunContinuation } from "./run-continuation.ts";
import { assignWorkspaceNames } from "./run-file-naming.ts";
import { copyFileToRun, RUN_FILE_STREAM_CONCURRENCY } from "./run-input-files.ts";
import type { FileOrigin, FileReference } from "./run-launcher/types.ts";
import { deleteRunFiles, streamRunFile, writeRunFilesManifest } from "./run-workspace-storage.ts";
import {
  consumeUploadStream,
  parseUploadUri,
  peekUploads,
  type UploadStreamSink,
} from "./uploads.ts";

/** Who launches a run: the space it launches in, its actor, and the files that actor may read. */
export interface RunInputCaller {
  orgId: string;
  spaceId: string;
  actor: Actor;
  /** The files among `ids` it reaches, in their own spaces; a refused one is left out. */
  resolveFiles(ids: readonly string[]): Promise<ResolvedFile[]>;
}

export function requestInputCaller(c: Context<AppEnv>): RunInputCaller {
  const orgId = c.get("orgId");
  const actor = getActor(c);
  return {
    orgId,
    spaceId: c.get("spaceId"),
    actor,
    resolveFiles: async (ids) =>
      resolveFilesAcrossSpaces(orgId, actor, ids, await requestFileAccess(c)),
  };
}

export interface RequestFileRef {
  origin: FileOrigin;
  index?: number;
  uri: string;
  kind: "upload" | "data" | "file";
}

export function paramOf(origin: FileOrigin): string {
  switch (origin.kind) {
    case "message":
      return "message.files";
    case "field":
      return `input.${origin.name}`;
    case "context":
      return "context_files";
  }
}

/** The files of a launch, for its record and its task. A list with nothing in it is absent. */
export interface RequestFiles {
  /** The files placed for the run: those its request names, then those it is given back. */
  uploadedFiles?: FileReference[];
  /** The uploads to store as files once the run's row exists, under the ids already recorded. */
  pendingFiles?: PendingUploadMaterialization[];
  /** The stored files the request names, once each, in their own spaces. */
  consumedFiles?: { id: string; spaceId: string }[];
  /** The files of earlier turns it is given back, once each: linked to it, but no input of it. */
  givenBackFiles?: { id: string; spaceId: string }[];
  /** The files of earlier turns it goes without. */
  leftOutFiles?: LeftOutFile[];
}

/** Decoded: 5.3 MiB of base64 in a JSON body of 10 MiB by default (`API_BODY_LIMIT_BYTES`). */
export const MAX_INLINE_FILE_BYTES = 4 * 1024 * 1024;

// Checked before decoding: an oversized payload is refused without allocating its bytes.
const MAX_INLINE_BASE64_LENGTH = Math.ceil(MAX_INLINE_FILE_BYTES / 3) * 4;

const BASE64_RE = /^[A-Za-z0-9+/]*$/;

interface InlineFile {
  mime: string;
  name?: string;
  bytes: Uint8Array;
}

export function parseDataUri(uri: string, param: string): InlineFile {
  const comma = uri.indexOf(",");
  if (comma === -1) {
    throw invalidRequest(`Field '${param}' data: URI is missing the ',' separator`, param);
  }
  const meta = uri.slice("data:".length, comma);
  const payload = uri.slice(comma + 1);

  const params = meta.split(";");
  // RFC 2397: an omitted mediatype defaults to text/plain.
  const mime = normalizeMime(params[0] || "text/plain") || "text/plain";
  let base64 = false;
  let name: string | undefined;
  for (const each of params.slice(1)) {
    if (each === "base64") {
      base64 = true;
    } else if (each.startsWith("name=")) {
      const raw = each.slice("name=".length);
      try {
        name = decodeURIComponent(raw);
      } catch {
        name = raw;
      }
    }
  }
  if (!base64) {
    throw invalidRequest(
      `Field '${param}' data: URI must be base64-encoded — use 'data:<mime>;base64,<payload>'`,
      param,
    );
  }
  if (payload.length > MAX_INLINE_BASE64_LENGTH) {
    throw payloadTooLarge(
      `Field '${param}' inline file exceeds ${MAX_INLINE_FILE_BYTES} bytes — use the staged-upload flow (createUpload + signed PUT) for larger files`,
    ).with({ param });
  }
  // Clients that send JSON alone often emit url-safe or unpadded base64. A remainder of 1 is out of
  // reach of any valid string: the payload was truncated.
  const normalized = payload.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (!BASE64_RE.test(normalized) || normalized.length % 4 === 1) {
    throw invalidRequest(`Field '${param}' data: URI payload is not valid base64`, param);
  }
  const bytes = new Uint8Array(Buffer.from(normalized, "base64"));
  if (bytes.byteLength === 0) {
    throw invalidRequest(`Field '${param}' data: URI payload is empty`, param);
  }
  if (bytes.byteLength > MAX_INLINE_FILE_BYTES) {
    throw payloadTooLarge(
      `Field '${param}' inline file exceeds ${MAX_INLINE_FILE_BYTES} bytes — use the staged-upload flow (createUpload + signed PUT) for larger files`,
    ).with({ param });
  }
  return { mime, ...(name ? { name } : {}), bytes };
}

/** The extension of an unnamed inline file, which lands on disk and so always needs a name. */
function extFromMime(mime: string): string {
  const known = extensionForMime(mime);
  if (known) return known;
  const subtype = mime.split("/")[1] ?? "";
  return /^[a-z0-9]{1,8}$/.test(subtype) ? subtype : "bin";
}

export function assertDocsWithinCap(files: { size: number }[], maxBytes: number): void {
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total > maxBytes) {
    throw payloadTooLarge(
      `Input files total ${total} bytes; the per-run limit is ${maxBytes} bytes`,
    );
  }
}

/** `recorded`: the file to record for each of `refs`. A refusal leaves nothing behind. */
export async function resolveRequestFiles(
  caller: RunInputCaller,
  runId: string,
  refs: readonly RequestFileRef[],
  { isReplay, continuation }: { isReplay: boolean; continuation: RunContinuation | undefined },
): Promise<RequestFiles & { recorded: Map<RequestFileRef, RecordedMessageFile> }> {
  const named = await placeNamedFiles(caller, runId, refs, isReplay);
  let placed = named.files;
  let stored = placed.map(({ name, workspaceName, size }) => ({
    name,
    workspace_name: workspaceName,
    size,
  }));
  let givenBack: Awaited<ReturnType<typeof giveBackFiles>> | undefined;
  try {
    if (continuation) {
      givenBack = await giveBackFiles(caller, runId, continuation, placed);
      stored = [...stored, ...givenBack.stored];
      placed = [...placed, ...givenBack.files];
    }
    // Once every file has streamed: it is what the run's teardown deletes.
    if (stored.length > 0) await writeRunFilesManifest(runId, stored);
  } catch (err) {
    const names = stored.map((file) => file.workspace_name);
    if (names.length > 0) await deleteRunFiles(runId, names);
    throw err;
  }
  return {
    recorded: named.recorded,
    uploadedFiles: unlessEmpty(placed),
    pendingFiles: unlessEmpty(named.pending),
    consumedFiles: unlessEmpty(named.consumed),
    givenBackFiles: unlessEmpty(givenBack?.sources),
    leftOutFiles: unlessEmpty(givenBack?.leftOut),
  };
}

const unlessEmpty = <T>(list: T[] | undefined) => (list?.length ? list : undefined);

/** A file a request names, and what the rest of the launch needs of it, however it is named. */
interface NamedFile {
  ref: RequestFileRef;
  name: string;
  type: string;
  /** For an upload, as declared: consuming it checks that its real size is that one. */
  size: number;
  /** The durable file to make of an upload. */
  pending?: PendingUploadMaterialization;
  /** The address the run records for it. */
  address: (workspaceName: string) => string;
  /** Puts its bytes in the run's storage. */
  store: (workspaceName: string) => Promise<unknown>;
}

/** The files of a request: judged whole, on what they declare, before any byte is streamed. */
async function placeNamedFiles(
  caller: RunInputCaller,
  runId: string,
  refs: readonly RequestFileRef[],
  isReplay: boolean,
): Promise<{
  files: FileReference[];
  pending: PendingUploadMaterialization[];
  consumed: { id: string; spaceId: string }[];
  recorded: Map<RequestFileRef, RecordedMessageFile>;
}> {
  // Before any content is decoded: the byte caps do not bound the COUNT (thousands of tiny files).
  const { RUN_MAX_FILES, WORKSPACE_MAX_FILES_BYTES } = getEnv();
  if (refs.length > RUN_MAX_FILES) {
    throw fileCountExceeded(
      `A run may carry at most ${RUN_MAX_FILES} input files (got ${refs.length})`,
    );
  }

  const uploads = refs
    .filter((ref) => ref.kind === "upload")
    .map((ref) => {
      const id = parseUploadUri(ref.uri);
      if (!id) throw invalidRequest(`Invalid upload URI '${ref.uri}'`, paramOf(ref.origin));
      return { ref, id };
    });
  const fileRefs = refs
    .filter((ref) => ref.kind === "file")
    .map((ref) => {
      const id = parseFileUri(ref.uri);
      if (!id) throw invalidRequest(`Invalid file URI '${ref.uri}'`, paramOf(ref.origin));
      return { ref, id };
    });
  const contents = refs
    .filter((ref) => ref.kind === "data")
    .map((ref) => {
      if (isReplay && strippedDataUriName(ref.uri) !== null) {
        throw conflict(
          "rerun_inline_input_unavailable",
          `Field '${paramOf(ref.origin)}' was provided as an inline data: URI on the original run — ` +
            "inline inputs are materialized into the run workspace and stripped from the stored " +
            "input, so they cannot be replayed via rerun_from. Re-send the file in `input` " +
            "(staged upload:// references are converted to durable appfile:// references).",
        ).with({ param: paramOf(ref.origin) });
      }
      return { ref, content: parseDataUri(ref.uri, paramOf(ref.origin)) };
    });

  // Two gates on a stored file: the ACL of its container, judged in the file's own space, then
  // `download`, which leaves a `user_upload` to its creator alone. Refused reads as missing (404).
  const readable = new Map(
    (fileRefs.length > 0 ? await caller.resolveFiles(fileRefs.map(({ id }) => id)) : []).map(
      (file) => [file.row.id, file],
    ),
  );
  const stored = fileRefs.map(({ ref, id }): NamedFile => {
    const param = paramOf(ref.origin);
    const file = readable.get(id);
    if (!file?.capabilities.download) throw notFound(`File '${id}' not found`).with({ param });
    return {
      ref,
      name: file.row.name,
      type: file.row.mime,
      size: file.row.size,
      address: () => ref.uri,
      store: async (workspaceName) => {
        if (await copyFileToRun(runId, file.row, workspaceName)) return;
        throw notFound(`File '${id}' content is missing`).with({ param });
      },
    };
  });

  const metas = await peekUploads(
    uploads.map(({ ref, id }) => ({ id, param: paramOf(ref.origin) })),
    caller,
  );
  // One for each place that names an upload: the run is given a copy in each.
  const staged = uploads.map(({ ref, id }): NamedFile => {
    const { name, mime, size } = metas.get(id)!;
    // Minted now, for the record; the file's own row waits for the run's (`files.run_id`).
    const fileId = prefixedId("file");
    return {
      ref,
      name,
      type: mime,
      size,
      pending: { uploadId: id, fileId },
      address: () => fileUri(fileId),
      store: (workspaceName) =>
        consumeUploadStream(id, caller, uploadSink(runId, workspaceName, { id, size })).catch(
          (err: unknown) => {
            throw err instanceof ApiError ? err.with({ param: paramOf(ref.origin) }) : err;
          },
        ),
    };
  });

  // In turn: of two whose content is refused, the first is the one told.
  const inline = await Array.fromAsync(contents, ({ ref, content }) =>
    inlineFile(runId, ref, content),
  );

  // This order is the one of the storage, the manifest and the prompt, and the one a later turn
  // finds the places again by (`conversation-files.ts`).
  const named = [...staged, ...inline, ...stored];
  // Each keeps its display name, and is stored under a unique one made from it.
  const workspaceNames = assignWorkspaceNames(named.map(({ name }) => name));
  const files = named.map((file, i) => ({ ...file, workspaceName: workspaceNames[i]! }));

  assertDocsWithinCap(files, WORKSPACE_MAX_FILES_BYTES);
  // The quota counts the uploads alone, which become files; a stored file is counted already.
  // `createFileFromUpload` checks again, on the exact bytes, in its transaction.
  await assertWithinFileLimits(
    caller.orgId,
    files.filter(({ pending }) => pending).map(({ size }) => size),
  );

  try {
    await mapWithConcurrency(files, RUN_FILE_STREAM_CONCURRENCY, (file) =>
      file.store(file.workspaceName),
    );
  } catch (err) {
    await deleteRunFiles(runId, workspaceNames);
    throw err;
  }

  return {
    files: files.map(({ ref, name, workspaceName, type, size }) => ({
      origin: ref.origin,
      name,
      workspaceName,
      type,
      size,
    })),
    pending: files.flatMap(({ pending }) => pending ?? []),
    consumed: [...readable.values()].map(({ row }) => ({ id: row.id, spaceId: row.spaceId })),
    recorded: new Map(
      files.map(({ ref, name, workspaceName, type, size, address }) => [
        ref,
        { uri: address(workspaceName), name, mime_type: type, size },
      ]),
    ),
  };
}

/** A file whose bytes came in the request, refused when they are not of the type it declares. */
async function inlineFile(
  runId: string,
  ref: RequestFileRef,
  { mime, name, bytes }: InlineFile,
): Promise<NamedFile> {
  const param = paramOf(ref.origin);
  const sniffed = await fileTypeFromBuffer(bytes);
  if (shouldEnforceSniffedMime(mime) && !sniffedMimeMatchesDeclared(mime, sniffed?.mime)) {
    throw invalidRequest(
      sniffed
        ? `Field '${param}' inline content type '${sniffed.mime}' does not match declared '${mime}'`
        : `Field '${param}' inline content does not match declared mime '${mime}'`,
      param,
    );
  }
  const place = ref.origin.kind === "field" ? ref.origin.name : param;
  const suffix = ref.index !== undefined ? `-${ref.index}` : "";
  return {
    ref,
    name: name ?? `${place}${suffix}.${sniffed?.ext ?? extFromMime(mime)}`,
    type: mime,
    size: bytes.byteLength,
    address: (workspaceName) => strippedDataUri(mime, workspaceName),
    store: (workspaceName) => streamRunFile(runId, workspaceName, new Blob([bytes]).stream()),
  };
}

/** Streams an upload into the run's storage, sniffed and hashed on the way: never whole in memory. */
function uploadSink(
  runId: string,
  workspaceName: string,
  upload: { id: string; size: number },
): UploadStreamSink {
  return async (src) => {
    const detection = await fileTypeStream(src);
    let bytes = 0;
    const hasher = new Bun.CryptoHasher("sha256");
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        // Stops at the declared size rather than copy a huge object declared small in full; one that
        // is too short is caught once drained, by `consumeUploadStream`.
        if (bytes > upload.size) {
          controller.error(
            invalidRequest(
              `Upload '${upload.id}' size mismatch: declared ${upload.size} bytes, exceeded mid-stream`,
            ),
          );
          return;
        }
        hasher.update(chunk);
        controller.enqueue(chunk);
      },
    });
    await streamRunFile(runId, workspaceName, detection.pipeThrough(counter));
    return { bytes, sniffedMime: detection.fileType?.mime, sha256: hasher.digest("hex") };
  };
}
