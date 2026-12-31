// SPDX-License-Identifier: Apache-2.0

/**
 * The files of a launch: those its request names, then those of the earlier turns it continues, each
 * checked for the caller and streamed into the run's workspace storage. A request names a file by:
 *
 *  - `upload://upl_xxx`, staged just before: consumed here, and recorded under the `appfile://`
 *    address of the durable file it becomes, so that a replay does not depend on the upload;
 *  - `appfile://file_xxx`, a stored file its caller may read: recorded as it is;
 *  - `data:<mime>;name=<filename>;base64,<payload>` (RFC 2397), the content itself, for a client
 *    that sends JSON alone: recorded without its payload.
 *
 * Which places of a request hold a file is its reader's to say (`request-resolution.ts`): a
 * reference comes here with its origin, and gets back the file to record there.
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
import type { RunContinuation } from "./run-continuation.ts";
import { assignWorkspaceNames } from "./run-file-naming.ts";
import { copyFileToRun, RUN_FILE_STREAM_CONCURRENCY } from "./run-input-files.ts";
import type { FileOrigin, FileReference } from "./run-launcher/types.ts";
import { deleteRunFiles, streamRunFile, writeRunFilesManifest } from "./run-workspace-storage.ts";
import {
  consumeUploadStream,
  isTextShapedMime,
  normalizeMime,
  parseUploadUri,
  peekUploads,
  sniffedMimeMatchesDeclared,
  type UploadMeta,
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

/** The caller of a launch request: files are read under the request's grants. */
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

/** A file a request names. */
export interface RequestFileRef<Origin extends FileOrigin = FileOrigin> {
  origin: Origin;
  index?: number;
  uri: string;
  /** The form of `uri`. */
  kind: "upload" | "data" | "file";
}

/** The place of a request that names the files of `origin`, as a refusal gives it. */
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
  /**
   * The files of earlier turns this run is given back, once each: linked to it like its inputs,
   * which they are not.
   */
  givenBackFiles?: { id: string; spaceId: string }[];
  /** The files of earlier turns it goes without. */
  leftOutFiles?: LeftOutFile[];
}

/**
 * Decoded ceiling of one inline `data:` file, which rides the JSON body (`API_BODY_LIMIT_BYTES`,
 * 10 MiB by default): 4 MiB are about 5.5 MiB of base64, and leave room for the rest of the request.
 */
export const MAX_INLINE_FILE_BYTES = 4 * 1024 * 1024;

// Checked before decoding: an oversized payload is refused without allocating its bytes.
const MAX_INLINE_BASE64_LENGTH = Math.ceil(MAX_INLINE_FILE_BYTES / 3) * 4;

const BASE64_RE = /^[A-Za-z0-9+/]*$/;

interface InlineFile {
  mime: string;
  name?: string;
  bytes: Uint8Array;
}

/**
 * Decode an inline `data:<mediatype>;name=<filename>;base64,<payload>` URI (RFC 2397; `name` is the
 * conventional filename parameter), under the per-file ceiling.
 */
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

/** Refuse (413) input files whose combined size exceeds the per-run ceiling. */
export function assertDocsWithinCap(files: { size: number }[], maxBytes: number): void {
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total > maxBytes) {
    throw payloadTooLarge(
      `Input files total ${total} bytes; the per-run limit is ${maxBytes} bytes`,
    );
  }
}

/**
 * Check the files `refs` name and stream them, with those of the conversation `continuation` gives
 * back, into the storage of run `runId`. `recorded` holds the file to record for each reference, in
 * the order of `refs`. A refusal leaves nothing behind.
 */
export async function resolveRequestFiles(
  caller: RunInputCaller,
  runId: string,
  refs: readonly RequestFileRef[],
  { isReplay, continuation }: { isReplay: boolean; continuation: RunContinuation | undefined },
): Promise<RequestFiles & { recorded: RecordedMessageFile[] }> {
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
  recorded: RecordedMessageFile[];
}> {
  if (refs.length === 0) return { files: [], pending: [], consumed: [], recorded: [] };

  const { orgId, spaceId, actor } = caller;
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
  const inline = refs
    .filter((ref) => ref.kind === "data")
    .map((ref) => {
      // A replayed run recorded the inline file without its payload: there is nothing to replay.
      if (isReplay && strippedDataUriName(ref.uri) !== null) {
        throw conflict(
          "rerun_inline_input_unavailable",
          `Field '${paramOf(ref.origin)}' was provided as an inline data: URI on the original run — ` +
            "inline inputs are materialized into the run workspace and stripped from the stored " +
            "input, so they cannot be replayed via rerun_from. Re-send the file in `input` " +
            "(staged upload:// references are converted to durable appfile:// references).",
        ).with({ param: paramOf(ref.origin) });
      }
      return { ref, file: parseDataUri(ref.uri, paramOf(ref.origin)) };
    });

  // The byte caps below do not bound the COUNT (thousands of tiny files).
  const { RUN_MAX_FILES, WORKSPACE_MAX_FILES_BYTES } = getEnv();
  if (refs.length > RUN_MAX_FILES) {
    throw fileCountExceeded(
      `A run may carry at most ${RUN_MAX_FILES} input files (got ${refs.length})`,
    );
  }

  // Two gates on a stored file: the ACL of its container, judged in the file's own space, then
  // `download`, which leaves a `user_upload` to its creator alone. Refused reads as missing (404).
  const readable = new Map(
    (fileRefs.length > 0 ? await caller.resolveFiles(fileRefs.map(({ id }) => id)) : []).map(
      (file) => [file.row.id, file],
    ),
  );
  const storedFiles = fileRefs.map(({ ref, id }) => {
    const file = readable.get(id);
    if (!file?.capabilities.download) {
      throw notFound(`File '${id}' not found`).with({ param: paramOf(ref.origin) });
    }
    return { ref, row: file.row };
  });

  // On DECLARED sizes: consuming an upload checks that its real size is the one it declared.
  const metas: Map<string, UploadMeta> =
    uploads.length > 0
      ? await peekUploads(
          uploads.map(({ ref, id }) => ({ id, param: paramOf(ref.origin) })),
          { orgId, spaceId, actor },
        )
      : new Map();
  assertDocsWithinCap(
    [
      ...metas.values(),
      ...inline.map(({ file }) => ({ size: file.bytes.byteLength })),
      ...storedFiles.map(({ row }) => ({ size: row.size })),
    ],
    WORKSPACE_MAX_FILES_BYTES,
  );
  // The quota counts the uploads alone, which become files; a stored file is counted already.
  // `createFileFromUpload` checks again, on the exact bytes, in its transaction.
  if (uploads.length > 0) {
    await assertWithinFileLimits(
      orgId,
      uploads.map(({ id }) => metas.get(id)!.size),
    );
  }

  const inlineSniffed = await Promise.all(inline.map(({ file }) => fileTypeFromBuffer(file.bytes)));
  inline.forEach(({ ref, file }, i) => {
    const sniffed = inlineSniffed[i]?.mime;
    if (file.mime === "application/octet-stream" || isTextShapedMime(file.mime)) return;
    if (sniffedMimeMatchesDeclared(file.mime, sniffed)) return;
    const param = paramOf(ref.origin);
    throw invalidRequest(
      sniffed
        ? `Field '${param}' inline content type '${sniffed}' does not match declared '${file.mime}'`
        : `Field '${param}' inline content does not match declared mime '${file.mime}'`,
      param,
    );
  });

  // Each file keeps its display name and is stored under a unique workspace name. The order
  // [uploads, inline, stored files] is the one of the storage, the manifest and the prompt, and the
  // one a later turn finds the places again by (`conversation-files.ts`).
  const inlineDisplayNames = inline.map(({ ref, file }, i) => {
    if (file.name) return file.name;
    const ext = inlineSniffed[i]?.ext ?? extFromMime(file.mime);
    const suffix = ref.index !== undefined ? `-${ref.index}` : "";
    return `${ref.origin.kind === "field" ? ref.origin.name : paramOf(ref.origin)}${suffix}.${ext}`;
  });
  const workspaceNames = assignWorkspaceNames([
    ...uploads.map(({ id }) => metas.get(id)!.name),
    ...inlineDisplayNames,
    ...storedFiles.map(({ row }) => row.name),
  ]);
  const inlineWorkspaceNames = workspaceNames.slice(uploads.length, uploads.length + inline.length);
  const storedWorkspaceNames = workspaceNames.slice(uploads.length + inline.length);

  let files: FileReference[];
  let pending: PendingUploadMaterialization[];
  try {
    const streamed = await mapWithConcurrency(
      uploads,
      RUN_FILE_STREAM_CONCURRENCY,
      async ({ ref, id }, i) => {
        const workspaceName = workspaceNames[i]!;
        const { name, mime, size, sha256 } = await consumeUploadStream(
          id,
          { orgId, spaceId, actor },
          uploadSink(runId, workspaceName, { id, size: metas.get(id)!.size }),
        ).catch((err: unknown) => {
          throw err instanceof ApiError ? err.with({ param: paramOf(ref.origin) }) : err;
        });
        const file: FileReference = {
          origin: ref.origin,
          name,
          workspaceName,
          type: mime,
          size,
        };
        // The id is minted now, for the record; the file's own row waits for the run's.
        return { file, stored: { uploadId: id, fileId: prefixedId("file"), sha256 } };
      },
    );
    pending = streamed.map(({ stored }) => stored);
    // One at a time: they are small, and in memory already.
    const written: FileReference[] = [];
    for (const [i, { ref, file }] of inline.entries()) {
      const workspaceName = inlineWorkspaceNames[i]!;
      await streamRunFile(runId, workspaceName, new Blob([file.bytes]).stream());
      written.push({
        origin: ref.origin,
        name: inlineDisplayNames[i]!,
        workspaceName,
        type: file.mime,
        size: file.bytes.byteLength,
      });
    }
    const copied = await mapWithConcurrency(
      storedFiles,
      RUN_FILE_STREAM_CONCURRENCY,
      async ({ ref, row }, i): Promise<FileReference> => {
        const copy = await copyFileToRun(runId, row, storedWorkspaceNames[i]!);
        if (!copy) {
          throw notFound(`File '${row.id}' content is missing`).with({
            param: paramOf(ref.origin),
          });
        }
        return { origin: ref.origin, ...copy };
      },
    );
    files = [...streamed.map(({ file }) => file), ...written, ...copied];
  } catch (err) {
    await deleteRunFiles(runId, workspaceNames);
    throw err;
  }

  // In the order of `files`.
  const addresses = [
    ...pending.map(({ fileId }) => fileUri(fileId)),
    ...inline.map(({ file }, i) => strippedDataUri(file.mime, inlineWorkspaceNames[i]!)),
    ...storedFiles.map(({ ref }) => ref.uri),
  ];
  const recorded = new Map(
    [...uploads, ...inline, ...storedFiles].map(
      ({ ref }, i): [RequestFileRef, RecordedMessageFile] => {
        const { name, type, size } = files[i]!;
        return [ref, { uri: addresses[i]!, name, mime_type: type, size }];
      },
    ),
  );
  return {
    files,
    pending,
    consumed: [...readable.values()].map(({ row }) => ({ id: row.id, spaceId: row.spaceId })),
    recorded: refs.map((ref) => recorded.get(ref)!),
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
