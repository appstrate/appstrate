// SPDX-License-Identifier: Apache-2.0

/** Inline runs (`POST /api/runs/inline`): the files their prompt and `context_files` may name. */

import { collectMountedFileIds } from "./request-resolution.ts";
import { fileUri, extractFileIdsFromText, isFileUri } from "@appstrate/core/file-uri";
import type { JSONSchemaObject } from "@appstrate/core/form";
import { invalidRequest, validationFailed } from "../lib/errors.ts";

/**
 * Reject an inline run whose model-authored `prompt` references `appfile://`
 * URIs the run cannot actually read.
 *
 * A run only receives a file when the manifest declares a file input field
 * AND the `appfile://` URI is passed through the top-level `input` in THAT
 * field — the platform then streams the file into the workspace under
 * `files/` (where `packages/runner-pi/src/workspace-files.ts` places a run's input files). An `appfile://`
 * URI merely pasted into the sub-agent's prompt text — or dropped into a
 * non-file input field — is inert: the runtime has no way to fetch it, so the
 * run launches against dead URIs and the sub-agent silently sees nothing. The chat model has been observed doing exactly this.
 * Fail loudly with a recoverable 400 that names the offending URIs and the exact
 * fix, so the chat model self-corrects (its prompt already retries recoverable
 * field-validation errors) instead of shipping silent garbage.
 *
 * The covered set is therefore the mounted file ids only —
 * `collectMountedFileIds`, which walks the DECLARED file fields
 * (`format:"uri"` + `contentMediaType`) via the same `collectFileRefs` logic the
 * consume path uses — not every `appfile://` string anywhere in the input JSON.
 * A URI in a plain string field counts as uncovered because it never mounts. The files a run is
 * given another way, with its message, for its context or back from the earlier turns it continues,
 * are `alsoMounted`.
 *
 * `appfile://` only, by design: this runs AFTER `resolveRequest`, which has
 * already rewritten any `upload://` input to a fresh `appfile://` id the model
 * never saw — so a symmetric `upload://` prompt-vs-input comparison would
 * false-positive on a correctly-declared upload field. There is also no
 * core-level canonical `upload://` text-scanner to reuse (the upload parser
 * lives in the apps/api uploads service), and the observed live failure is
 * `appfile://` URIs. Pure — exported for unit tests.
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
        "The run prompt references appfile:// URIs the caller cannot read, so they cannot be " +
        "mounted into the run. Pass only appfile:// URIs you have access to — either in " +
        "`context_files` or through a file input field declared in manifest.input.schema " +
        '({"type":"string","format":"uri","contentMediaType":"<mime>"}). Unresolvable: ' +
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
