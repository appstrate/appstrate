// SPDX-License-Identifier: Apache-2.0

/** Inline runs (`POST /api/runs/inline`): the files their prompt and `context_files` may name. */

import { collectMountedFileIds } from "./request-resolution.ts";
import { fileUri, extractFileIdsFromText, isFileUri } from "@appstrate/core/file-uri";
import type { JSONSchemaObject } from "@appstrate/core/form";
import { invalidRequest, validationFailed } from "../lib/errors.ts";

/**
 * Refuses an inline run whose model-authored `prompt` names `appfile://` files the run is not
 * given: an address in a text mounts nothing, and the run would silently see no file.
 *
 * It is given those of the DECLARED file fields of `input`, never of a plain text one, and those
 * `alsoMounted`: with its message, for its context, or back from the run it continues.
 *
 * `appfile://` alone: this runs after `resolveRequest`, which rewrote each `upload://` of the input
 * to an `appfile://` the model never saw, so an upload correctly sent in a field would be refused.
 */
export function assertPromptFilesCoveredByInput(
  prompt: string,
  input: unknown,
  inputSchema: JSONSchemaObject | undefined,
  alsoMounted: readonly string[] = [],
): void {
  const uncovered = uncoveredPromptFileIds(prompt, input, inputSchema).filter(
    (id) => !alsoMounted.includes(id),
  );
  if (uncovered.length === 0) return;
  throw promptFilesNotMountedError(uncovered);
}

/**
 * The `appfile://` ids a prompt names that the resolved input does NOT mount.
 * Pure, no I/O — the detection primitive behind
 * {@link assertPromptFilesCoveredByInput}.
 */
function uncoveredPromptFileIds(
  prompt: string,
  input: unknown,
  inputSchema: JSONSchemaObject | undefined,
): string[] {
  const promptIds = extractFileIdsFromText(prompt);
  if (promptIds.length === 0) return [];
  const covered = collectMountedFileIds(inputSchema, input);
  return promptIds.filter((id) => !covered.has(id));
}

/** The recoverable 400 for prompt-named files the run cannot be given. */
function promptFilesNotMountedError(fileIds: readonly string[]): Error {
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
