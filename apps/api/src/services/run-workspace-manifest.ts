// SPDX-License-Identifier: Apache-2.0

/**
 * Run-workspace object layout + files-manifest parsing.
 *
 * A run's input objects all live under its runId in the `run-workspace`
 * bucket:
 *
 *   `<runId>/manifest.json`         the files manifest (also the DELETION INDEX)
 *   `<runId>/files/<name>`          one object per input file
 *
 * The manifest doubles as the deletion index — teardown enqueues the manifest
 * key, and the outbox worker expands the manifest into its file
 * keys (see `storage-deletion.ts`) through {@link parseRunFilesManifest} — a
 * name that is not a single safe path segment would otherwise let a
 * corrupted/tampered manifest steer a deletion out of the run's own prefix.
 *
 * This module is a LEAF: it holds no I/O and imports nothing from the service
 * graph, so both `run-workspace-storage.ts` (which enqueues deletions) and
 * `storage-deletion.ts` (which executes them) can depend on it without a cycle.
 */

/** Bucket holding every per-run input object. */
export const RUN_WORKSPACE_BUCKET = "run-workspace";

/**
 * Manifest entry of one input file.
 *
 * `name` is the human display name; `workspace_name` (snake_case in storage) is
 * the unique single-segment filename the file is stored under and placed at in
 * the run's `files/`. The two are separated so two files sharing a display name
 * never overwrite each other — see run-file-naming.ts.
 */
export interface RunFileMeta {
  name: string;
  workspace_name: string;
  size: number;
}

/** The files manifest: ONE key, written by upload-consume and read by the deletion worker. */
export interface RunFilesManifest {
  files: RunFileMeta[];
}

/** Key of a run's files manifest (the deletion index). */
export const runWorkspaceManifestKey = (runId: string): string => `${runId}/manifest.json`;

/**
 * Key of one input file inside a run's workspace prefix.
 *
 * The `files/` segment is a STORAGE LAYOUT: every input object of every run
 * lives under it, and the deletion index resolves teardown keys through this
 * same builder. Changing it strands the objects of every in-flight run — with
 * no error until placing a file finds it missing — so it moves only alongside a
 * pass over the objects already stored.
 */
export const runWorkspaceFileKey = (runId: string, workspaceName: string): string =>
  `${runId}/files/${workspaceName}`;

/** Matches a files-manifest key, capturing the runId that owns it. */
const MANIFEST_KEY_RE = /^([^/]+)\/manifest\.json$/;

/**
 * The runId owning a manifest key, or null when the key is not a manifest. Used
 * by the outbox worker to decide whether a job is a plain object delete or a
 * manifest expansion.
 */
export function parseRunWorkspaceManifestKey(storageKey: string): string | null {
  return MANIFEST_KEY_RE.exec(storageKey)?.[1] ?? null;
}

/**
 * Is `name` a single, safe path segment? Anything else (empty, `.`, `..`, or a
 * name containing a separator) would escape the run's `files/` prefix when
 * concatenated into a key.
 */
function isSafeSegment(name: string): boolean {
  return (
    name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\")
  );
}

/**
 * Parse + validate a files manifest read from storage. `files` is the only key
 * read: an object carrying any other key (a `documents` spelling) throws
 * here — an explicit `Invalid run workspace manifest` (the deletion job
 * retries, then dead-letters) rather than a teardown silently skipping every
 * input object. Throws on anything else that is not a well-formed manifest too: bad
 * JSON, `files` absent or not an array, an entry that is not an object, a
 * non-string `workspace_name`, or a `workspace_name` that is not a single safe
 * path segment.
 *
 * Strict by design — the deletion path derives object keys from
 * `workspace_name`. Failing loudly on a malformed manifest keeps a corrupted
 * index from deleting outside the run's prefix; the deletion job simply retries
 * and surfaces as a dead letter rather than silently traversing.
 */
export function parseRunFilesManifest(bytes: Uint8Array, storageKey: string): RunFilesManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error(`Invalid run workspace manifest (not JSON): ${storageKey}`);
  }
  const root = parsed as { files?: unknown } | null;
  const files = root?.files;
  if (!Array.isArray(files)) {
    throw new Error(`Invalid run workspace manifest: ${storageKey}`);
  }
  const entries = files.map((entry) => {
    const e = entry as Partial<RunFileMeta> | null;
    const workspaceName = e?.workspace_name;
    if (typeof workspaceName !== "string" || !isSafeSegment(workspaceName)) {
      throw new Error(`Invalid file name in run workspace manifest: ${storageKey}`);
    }
    return {
      name: typeof e?.name === "string" ? e.name : workspaceName,
      workspace_name: workspaceName,
      size: typeof e?.size === "number" ? e.size : 0,
    };
  });
  return { files: entries };
}
