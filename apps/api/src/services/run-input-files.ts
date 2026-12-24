// SPDX-License-Identifier: Apache-2.0

/**
 * What a launch does with a file it is given, whether its own input names the file
 * (`input-parser.ts`) or an earlier turn of its conversation does (`conversation-files.ts`): the
 * copy into the run's workspace storage, the marker an inline one leaves, the audit of its use.
 */

import type { ParsedInput } from "./input-parser.ts";
import { streamFileContent, type FileRow } from "./files.ts";
import { streamRunFile } from "./run-workspace-storage.ts";
import type { FileReference } from "./run-launcher/types.ts";

/**
 * Cap on how many input files stream into the run workspace at once. Each
 * in-flight stream holds a storage-adapter buffer (~5 MiB for the S3 multipart
 * part), so an unbounded `Promise.all` over a large array-file field could pin
 * `files × 5 MiB`. Bounding it keeps the per-run streaming memory floor flat
 * regardless of file count.
 */
export const RUN_FILE_STREAM_CONCURRENCY = 4;

/**
 * Copy a stored file into the run's workspace storage: its bytes were validated when it was
 * created, and it stays the one durable file. Null when its content is gone.
 */
export async function copyFileToRun(
  runId: string,
  file: FileRow,
  workspaceName: string,
): Promise<FileReference | null> {
  const content = await streamFileContent(file.storageKey);
  if (!content) return null;
  await streamRunFile(runId, workspaceName, content);
  return { name: file.name, workspaceName, type: file.mime, size: file.size };
}

/**
 * Payload-stripped form of an inline data URI — what replaces the original
 * value in the run input before it is persisted (run record, prompt
 * templates). Keeps the run row small: the bytes live in the run workspace as
 * a file, referenced by its workspace name.
 */
export function strippedDataUri(mime: string, workspaceName: string): string {
  return `data:${mime};name=${encodeURIComponent(workspaceName)};base64,`;
}

/** The workspace name a {@link strippedDataUri} holds; null for any other value. */
export function strippedDataUriName(uri: string): string | null {
  const name = /^data:[^,;]*;name=([^,;]*);base64,$/.exec(uri)?.[1];
  if (name === undefined) return null;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** One `file.consumed` per file the run was given, `givenBack` telling an earlier turn's. */
export function filesConsumedEvents(
  runId: string,
  { consumedFiles = [], givenBackFiles = [] }: ParsedInput,
) {
  const event = (file: { id: string; spaceId: string }, givenBack: boolean) => ({
    action: "file.consumed",
    resourceType: "file",
    resourceId: file.id,
    after: { runId, fileSpaceId: file.spaceId, ...(givenBack ? { givenBack } : {}) },
  });
  return [
    ...consumedFiles.map((file) => event(file, false)),
    ...givenBackFiles.map((file) => event(file, true)),
  ];
}
