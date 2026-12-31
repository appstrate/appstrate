// SPDX-License-Identifier: Apache-2.0

/** Inline runs (`POST /api/runs/inline`): the files their prompt and `context_files` may name. */

import { fileUri, extractFileIdsFromText, isFileUri } from "@appstrate/core/file-uri";
import { invalidRequest, validationFailed } from "../lib/errors.ts";

/**
 * Refuses an inline run whose model-authored `prompt` names `appfile://` files the run is not
 * given: an address in a text mounts nothing, and the run would silently see no file.
 *
 * `given`: the stored files the request names (in a file field, with its message, for its context),
 * and those it is given back from the run it continues.
 */
export function assertPromptFilesGiven(prompt: string, given: readonly string[]): void {
  const missing = extractFileIdsFromText(prompt).filter((id) => !given.includes(id));
  if (missing.length > 0) throw promptFilesNotGivenError(missing);
}

/** The recoverable 400 for prompt-named files the run cannot be given. */
function promptFilesNotGivenError(fileIds: readonly string[]): Error {
  return validationFailed([
    {
      field: "prompt",
      code: "file_uri_in_prompt",
      title: "File URI In Prompt",
      message:
        "The prompt names files this run is not given, and naming one gives it nothing. Send the " +
        "appfile:// URI of each in `context_files`, in `message.files` when the manifest declares " +
        "a message with attachments, or in a file field declared in manifest.input.schema " +
        '({"type":"string","format":"uri","contentMediaType":"<mime>"}). Not given: ' +
        fileIds.map(fileUri).join(", "),
    },
  ]);
}

/**
 * Normalize the caller's `context_files` argument into `appfile://` URIs, once each.
 * Rejects anything that is not an `appfile://` URI with a 400 naming the
 * offending entry — an `upload://`/`https://` value would otherwise be mounted
 * under a contract that only promises durable, ACL-checked files.
 */
export function normalizeContextFileUris(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw invalidRequest("`context_files` must be an array of appfile:// URIs", "context_files");
  }
  const uris = value.map((entry): string => {
    if (!isFileUri(entry)) {
      throw invalidRequest(
        "`context_files` entries must be appfile:// URIs (typically taken from a previous " +
          `run's files result) — got ${JSON.stringify(entry)}`,
        "context_files",
      );
    }
    return entry;
  });
  return [...new Set(uris)];
}
