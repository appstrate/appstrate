// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * What a run reads by URI through `read_resource`, and nothing else:
 *
 * - `skill://…` and `integration://…`: documents of the run's frozen bundle, never the
 *   space's current skills;
 * - `appstrate://tool-output/…`: a large tool result kept for THIS run (another run's link
 *   resolves to nothing, the store being keyed by owner);
 * - without a sandbox, `appstrate://run-input/…`: a file the run was launched with, read from
 *   the copy the launch streamed into the run's workspace storage, as a run with a sandbox reads
 *   it from `./files/`. The launch authorised each file against the launcher's access; the run
 *   reads only its copy;
 * - when it can launch runs, `appstrate://run-result/…`: the whole result of a run it launched,
 *   which the model received cut, or where that run stands until it ends; and `appfile://…`: a
 *   text file one of its descendants published.
 *
 * Nothing here touches the host's file system.
 */

import { parseFileUri } from "@appstrate/core/file-uri";
import type { Bundle, PromptViewUpload } from "@appstrate/afps-runtime/bundle";
import { bundleResourceKinds, readBundleResource } from "@appstrate/afps-runtime/bundle";
import {
  MAX_SOURCE_BYTES,
  boundedSourceRead,
  type LargeResultOwner,
  type LargeResultStore,
} from "@appstrate/runner-pi/large-result";
import { readExactBytes } from "../files.ts";
import { isTextShapedMime, normalizeMime } from "../mime-policy.ts";
import { downloadRunFileStream } from "../run-workspace-storage.ts";
import type { FileReference } from "../run-launcher/types.ts";

/** The text of a resource, as `read_resource` serves it. */
export interface ResourceText {
  text: string;
  mimeType?: string;
}

interface RunResources {
  runId: string;
  bundle: Bundle;
  /** The input files it reads by URI. Absent for a run with a workspace, which holds them. */
  files?: readonly FileReference[];
  /**
   * The whole result of a run it launched, by run id, or where that run stands while it runs,
   * throwing why there is neither to read; null for a run it did not launch. Absent for a run that
   * can launch none.
   */
  readChildResult?: (runId: string) => Promise<string | null>;
  /**
   * A text file one of its descendants published, by file id, throwing why it has no text to read;
   * null for any other file. Absent for a run that can launch none.
   */
  readChildFile?: (fileId: string, signal?: AbortSignal) => Promise<ResourceText | null>;
}

const RUN_RESULT_URI_PREFIX = "appstrate://run-result/";

/** Where a run reads the whole result of a run it launched, and until it ends where it stands. */
export const runResultUri = (runId: string) => `${RUN_RESULT_URI_PREFIX}${runId}`;

const RUN_INPUT_URI_PREFIX = "appstrate://run-input/";

const runInputUri = (file: FileReference) =>
  `${RUN_INPUT_URI_PREFIX}${encodeURIComponent(file.workspaceName)}`;

/** Text the reader serves: a binary file has no text to chunk, a larger one is not loaded. */
export const isReadable = (file: { type: string; size: number }) =>
  isTextShapedMime(normalizeMime(file.type)) && file.size <= MAX_SOURCE_BYTES;

/** The text of a readable file, whose bytes `read` loads; null when they are gone. */
export function readFileText(
  file: { type: string; size: number },
  read: () => Promise<Uint8Array | null>,
  signal?: AbortSignal,
): Promise<ResourceText | null> {
  return boundedSourceRead(
    file.size,
    async () => {
      const bytes = await read();
      return bytes
        ? { text: new TextDecoder().decode(bytes), mimeType: normalizeMime(file.type) }
        : null;
    },
    signal,
  );
}

/** What the prompt says of an input file wherever the run reads it: what it is, how it was given. */
export function describeRunInputFile({ name, size, givenBack, origin }: FileReference) {
  return {
    name,
    size,
    ...(givenBack ? { givenBack } : {}),
    // An inline run's context came neither with a message nor in a field.
    ...(origin && origin.kind !== "context" ? { origin } : {}),
  };
}

/** A run's input files as the prompt lists them: by URI, or as unreadable here. */
export function listRunInputFiles(files: readonly FileReference[]): PromptViewUpload[] {
  return files.map((file) => ({
    ...describeRunInputFile(file),
    path: runInputUri(file),
    type: normalizeMime(file.type),
    ...(isReadable(file) ? {} : { unreadable: true as const }),
  }));
}

/**
 * `read_resource`'s description for one run: the URIs its resolver serves, and no other. It says
 * nothing of the files a launch brought: a provider caches the tools before the conversation.
 */
export function describeRunResources(resources: RunResources): string {
  const kinds = bundleResourceKinds(resources.bundle);
  const served = [
    ...(kinds.skills ? ["a skill's file (`skill://…`)"] : []),
    ...(kinds.integrations ? ["an integration's documentation (`integration://…`)"] : []),
    ...(resources.files ? ["a file the run was launched with (`appstrate://run-input/…`)"] : []),
    ...(resources.readChildResult
      ? [
          "a child run's result you received cut, in whole, or where that child stands while it " +
            "runs (`appstrate://run-result/…`)",
        ]
      : []),
    ...(resources.readChildFile
      ? ["a text file published by a child run, or by a run launched below it (`appfile://…`)"]
      : []),
    "a tool result too large to show inline (`appstrate://tool-output/…`)",
  ];
  const list =
    served.length === 1 ? served[0] : `${served.slice(0, -1).join(", ")}, or ${served.at(-1)}`;
  return (
    `Read a resource by its URI: ${list}. Returns a range of characters with the offset to ` +
    "continue from and the total size, or, with `pattern`, the lines that contain a literal text."
  );
}

/** The resolver of `read_resource` for one run. */
export function createRunResourceResolver(
  resources: RunResources,
  store: LargeResultStore,
  owner: LargeResultOwner,
): (uri: string, signal?: AbortSignal) => Promise<ResourceText | null> {
  const byUri = new Map((resources.files ?? []).map((file) => [runInputUri(file), file]));
  return async (uri, signal) => {
    const document = readBundleResource(resources.bundle, uri);
    if (document) return document;
    const kept = store.read(owner, uri);
    if (kept) return kept;
    if (resources.readChildResult && uri.startsWith(RUN_RESULT_URI_PREFIX)) {
      const text = await resources.readChildResult(uri.slice(RUN_RESULT_URI_PREFIX.length));
      return text === null ? null : { text, mimeType: "application/json" };
    }
    const fileId = parseFileUri(uri);
    if (fileId) return (await resources.readChildFile?.(fileId, signal)) ?? null;
    const file = byUri.get(uri);
    if (!file || !isReadable(file)) return null;
    return readFileText(
      file,
      async () => {
        const stream = await downloadRunFileStream(resources.runId, file.workspaceName);
        return stream ? readExactBytes(stream, file.size, signal) : null;
      },
      signal,
    );
  };
}
