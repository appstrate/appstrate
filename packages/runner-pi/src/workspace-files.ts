// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The run's files in its workspace, whatever holds the workspace:
 *
 * - in: the bundle's skills (`.pi/skills/<id>/…`) and the run's input files
 *   (`files/<name>`), placed by {@link placeRunFiles} through a
 *   {@link WorkspacePort};
 * - out: the files under `outputs/`, published at the end of the run by
 *   {@link sweepOutputs} (one rule, two sources: a directory of this machine,
 *   a port for a sandbox), and the `publish_file`
 *   uploader over a port ({@link createPortFileUploader}).
 */

import { posix } from "node:path";
import type { Bundle } from "@appstrate/afps-runtime/bundle";
import type { RunArtifactsSummary } from "@appstrate/afps-runtime/runner";
import { getErrorMessage } from "@appstrate/core/errors";
import { sanitizeFilename } from "@appstrate/core/naming";
import { bundleWorkspaceMembers } from "./bundle-extensions.ts";
import { filePublishedStep, type PublishedFile } from "./harness-tools.ts";
import type { TranscriptStepEntry } from "./transcript/driver.ts";
import {
  admitListing,
  statWorkspaceFile,
  workspaceRelativePath,
  type WorkspacePort,
} from "./workspace-port.ts";

/** The workspace directory the run's input files land in, and the one the prompt announces. */
const INPUT_FILES_DIR = "files";

/**
 * Where the input file named `workspaceName` lands, workspace-relative, or
 * `null` for a name that is not one plain path segment: the platform
 * sanitises names to one segment, and a malformed manifest never writes
 * outside `files/`. `root` is the run's placement root ({@link placeRunFiles}).
 */
export function inputFilePath(workspaceName: string, root = ""): string | null {
  if (
    !workspaceName ||
    workspaceName === "." ||
    workspaceName === ".." ||
    /[/\\]/.test(workspaceName)
  ) {
    return null;
  }
  return `${root}${INPUT_FILES_DIR}/${workspaceName}`;
}

/** An input file of the run, opened only when it is placed. */
export interface RunInputFile {
  /** The unique single-segment name the platform gave it (`workspace_name`). */
  workspaceName: string;
  open(signal?: AbortSignal): Promise<Uint8Array | ReadableStream<Uint8Array>>;
}

/**
 * Put the run's files in its workspace through `port`, where a local
 * workspace holds them: the bundle's skill members
 * ({@link bundleWorkspaceMembers}) and the input files ({@link inputFilePath}).
 * One file at a time: input sets are small and a file may be large.
 * `root` prefixes every path: empty for the run whose workspace it is, a
 * directory of its own (with its final `/`) for a run sharing another's.
 */
export async function placeRunFiles(
  port: WorkspacePort,
  run: { bundle: Bundle; inputs: readonly RunInputFile[]; root?: string },
  signal?: AbortSignal,
): Promise<void> {
  const o = signal ? { signal } : {};
  const root = run.root ?? "";
  for (const member of bundleWorkspaceMembers(run.bundle)) {
    for (const file of member.files) await port.write(`${root}${file.path}`, file.bytes, o);
  }
  for (const input of run.inputs) {
    const target = inputFilePath(input.workspaceName, root);
    if (!target) throw new Error(`Refusing unsafe file name: ${input.workspaceName}`);
    await port.write(target, await input.open(signal), o);
  }
}

/**
 * Stable, machine-readable classification of an abandoned file upload,
 * carried on {@link UploadError.code} so the sweep records WHY a deliverable
 * was lost without parsing a human message:
 *   - `file_too_large`  — over the per-file / per-run cap.
 *   - `quota_exceeded`  — the organization's storage quota.
 *   - `conflict`        — the run is no longer running (published after finalize).
 *   - `upload_failed`   — network error / timeout / 5xx / 429 exhausted after retries.
 */
const UPLOAD_FAILURE_CODES = [
  "file_too_large",
  "quota_exceeded",
  "conflict",
  "upload_failed",
] as const;
export type UploadFailureCode = (typeof UPLOAD_FAILURE_CODES)[number];

/**
 * Every `code` a row of the artifacts summary can carry
 * ({@link summarizeArtifacts}): the {@link UploadFailureCode}s, then
 * `file_limit` (a file left out at the run's file cap), `listing_truncated`,
 * `unsafe_name` and `listing_failed` (`outputs/` as a whole).
 */
export const ARTIFACT_FAILURE_CODES = [
  ...UPLOAD_FAILURE_CODES,
  "file_limit",
  "listing_truncated",
  "unsafe_name",
  "listing_failed",
] as const;
type ArtifactFailureCode = (typeof ARTIFACT_FAILURE_CODES)[number];

/**
 * A file upload the uploader definitively abandoned, with its typed
 * {@link UploadFailureCode}. Extends `Error` so the `publish_file` tool
 * surfaces `.message`.
 */
export class UploadError extends Error {
  readonly code: UploadFailureCode;
  constructor(code: UploadFailureCode, message: string) {
    super(message);
    this.name = "UploadError";
    this.code = code;
  }
}

/**
 * Why the sweep did NOT publish a listed file. All are NON-fatal:
 *   - `already_published` — its source+sha or `${sha}:${name}` was already stored.
 *   - `hidden`            — a dotfile / file under a hidden dir (never swept).
 *   - `oversized`         — over the per-file cap. A LOST deliverable — the
 *     artifacts summary promotes it to a `file_too_large` failure.
 *   - `file_limit`        — the run already holds `maxFiles` files. A LOST
 *     deliverable, summarised as a `file_limit` failure.
 */
export type SweepSkipReason = "already_published" | "hidden" | "oversized" | "file_limit";

/**
 * Outcome of a {@link sweepOutputs} pass: what reached durable storage, what
 * was not published and why, and the deliverables the uploader definitively
 * abandoned. `name` is the path under `outputs/`. `truncated`: the listing of
 * `outputs/` stopped before its end, so files past it were never seen;
 * `refused`: listed entries whose path was not safe to use, never read;
 * `listingFailed`: the listing of `outputs/` itself failed, so nothing under
 * it was seen and the other fields are empty.
 */
export interface SweepResult {
  published: Array<{ name: string; sha256: string; size: number }>;
  skipped: Array<{ name: string; reason: SweepSkipReason }>;
  failed: Array<{ name: string; code: UploadFailureCode; message: string }>;
  truncated: boolean;
  refused: number;
  listingFailed?: true;
}

/** The files `outputs/` holds, as one listing of it names them. */
interface OutputsListing {
  /** Each file's path under `outputs/` (`/`-separated) and its listed size. */
  files: Array<{ rel: string; size: number }>;
  /** The listing stopped before its end; `returned` is how many entries it held. */
  truncated: boolean;
  returned: number;
  /** Listed entries refused as unsafe ({@link admitListing}). */
  refused: number;
}

/** `outputs/` of a workspace, as a sweep reads it. */
export interface OutputsSource {
  /** One listing of `outputs/`; empty when there is none. */
  list(): Promise<OutputsListing>;
  /**
   * The identity the uploader records for this file (its `publishedSourceHashes`
   * key) and the sha256 of its bytes.
   */
  identify(rel: string): Promise<{ source: string; sha256: string }>;
  /** The signal every read and upload of the sweep is given. */
  readonly signal?: AbortSignal;
}

/**
 * The `publish_file` uploader over a port. The sweep hands it the size its
 * listing already gave (`listed`) and its signal, so a swept file costs no
 * lookup of its own.
 */
type PortFileUploader = (
  path: string,
  name?: string,
  listed?: { size: number },
  signal?: AbortSignal,
) => Promise<PublishedFile>;

/** What was published out of a workspace, as an uploader records it. */
export interface PublishedIdentities {
  /** Server identities `${sha256}:${sanitizedName}`. */
  keys: Set<string>;
  /** Source identity → last published sha256. */
  sources: Map<string, string>;
}

export interface SweepOutputsDeps {
  /** The uploader the `publish_file` tool uses. */
  uploader: PortFileUploader;
  /** Server identities `${sha256}:${sanitizedName}` published by this run, shared with the uploader. */
  publishedKeys: Set<string>;
  /** Source identity → last published sha256, shared with the uploader. */
  publishedSourceHashes: Map<string, string>;
  /**
   * The same two records of the runs sharing the workspace: what one of them published is not
   * published again, and does not count toward `maxFiles`.
   */
  sharers?: PublishedIdentities;
  /** Per-file ceiling; files above it are skipped with a warning (the server also caps). */
  maxFileBytes: number;
  /**
   * Files the run may publish in all (`RUN_MAX_FILES`), counted on
   * `publishedKeys`: the sweep uploads no file past it.
   */
  maxFiles: number;
  /** Records the `file_published` step of each swept file. */
  emit: (step: TranscriptStepEntry) => void | Promise<void>;
  /** Structured warning logger (non-fatal — the sweep never blocks finalize). */
  logWarn?: (message: string, data?: Record<string, unknown>) => void;
}

/** Max files uploaded concurrently by a single sweep — bounds egress. */
const SWEEP_CONCURRENCY = 3;

/**
 * Publish every file under `outputs/` the run did not already publish. Runs
 * after the agent session ends and before the finalize event, so the
 * published files surface as transcript steps.
 *
 * One listing of `outputs/` gives every file and its size; no file is looked
 * up again. Bounded: a file larger than `maxFileBytes` is `oversized`, and
 * once the run holds `maxFiles` files every further one is `file_limit`
 * (both LOST deliverables — see {@link summarizeArtifacts}); an unchanged
 * source recorded by `publish_file`, or a file whose `${sha}:${name}` key is
 * already in `publishedKeys`, is `already_published`. Per-file upload errors
 * are COLLECTED into {@link SweepResult.failed}, never swallowed, yet a single
 * failure never blocks or fails the run's finalize.
 *
 * Naming: the published `name` is the basename — the sweep FLATTENS the
 * relative path. Two files with the same basename and different content both
 * publish; the same basename and identical bytes collapse to one file, the
 * server's dedup identity. The result still lists each source path.
 *
 * A failed listing of `outputs/` (one recursive listing: there is no walk
 * below it to fail on its own) is a result, `listingFailed`, never a throw:
 * the run says it could not look. The one throw left is an abort of
 * `source.signal`, which propagates as it is.
 */
export async function sweepOutputs(
  source: OutputsSource,
  deps: SweepOutputsDeps,
): Promise<SweepResult> {
  let listing: OutputsListing;
  try {
    listing = await source.list();
  } catch (err) {
    if (source.signal?.aborted) throw err;
    deps.logWarn?.("outputs sweep could not list outputs/", { error: getErrorMessage(err) });
    return {
      published: [],
      skipped: [],
      failed: [],
      truncated: false,
      refused: 0,
      listingFailed: true,
    };
  }
  const result: SweepResult = {
    published: [],
    skipped: [],
    failed: [],
    truncated: listing.truncated,
    refused: listing.refused,
  };
  if (listing.truncated) {
    deps.logWarn?.("outputs sweep saw a listing cut before its end", {
      entries: listing.returned,
    });
  }
  if (listing.refused > 0) {
    deps.logWarn?.("outputs sweep refused listed entries with unsafe paths", {
      refused: listing.refused,
    });
  }
  const full = () => deps.publishedKeys.size >= deps.maxFiles;

  const publishEntry = async ({ rel, size }: { rel: string; size: number }): Promise<void> => {
    // Hidden files are never swept: a dotfile (`.env`, `.netrc`) or anything
    // under a hidden directory (`.git/`) must not become an org-visible file
    // implicitly — only the explicit `publish_file` tool may publish them.
    if (rel.split("/").some((seg) => seg.startsWith("."))) {
      deps.logWarn?.("outputs sweep skipped hidden file", { file: rel });
      result.skipped.push({ name: rel, reason: "hidden" });
      return;
    }
    if (size > deps.maxFileBytes) {
      deps.logWarn?.("outputs sweep skipped oversized file", {
        file: rel,
        size,
        maxFileBytes: deps.maxFileBytes,
      });
      result.skipped.push({ name: rel, reason: "oversized" });
      return;
    }
    if (full()) {
      result.skipped.push({ name: rel, reason: "file_limit" });
      return;
    }

    let identity: string;
    let sha: string;
    try {
      ({ source: identity, sha256: sha } = await source.identify(rel));
    } catch (err) {
      // Vanished since the listing, or unreadable — a dropped deliverable,
      // visible rather than silently gone.
      result.failed.push({ name: rel, code: "upload_failed", message: getErrorMessage(err) });
      deps.logWarn?.("outputs sweep could not read a deliverable", {
        file: rel,
        error: getErrorMessage(err),
      });
      return;
    }
    const fileName = posix.basename(rel);
    if (
      deps.publishedSourceHashes.get(identity) === sha ||
      deps.sharers?.sources.get(identity) === sha
    ) {
      // This exact, unchanged file was already published explicitly, perhaps
      // under another display name: the source identity prevents a duplicate.
      result.skipped.push({ name: rel, reason: "already_published" });
      return;
    }
    // Keyed on the SANITIZED name: the server stores `sanitizeFilename(name)`,
    // indexes `(run_id, sha256, name)` on it, and the uploader records it back.
    const key = `${sha}:${sanitizeFilename(fileName)}`;
    if (deps.publishedKeys.has(key) || deps.sharers?.keys.has(key)) {
      result.skipped.push({ name: rel, reason: "already_published" });
      return;
    }
    // Checked again where the key is reserved: another upload may have taken
    // the last place while this file was read.
    if (full()) {
      result.skipped.push({ name: rel, reason: "file_limit" });
      return;
    }
    // Reserved before the async upload so two identical files under the same
    // name do not both publish, and the uploads in flight count against
    // `maxFiles`; rolled back on failure.
    deps.publishedKeys.add(key);
    let doc: PublishedFile;
    try {
      doc = await deps.uploader(`${OUTPUTS_DIR}/${rel}`, fileName, { size }, source.signal);
    } catch (err) {
      deps.publishedKeys.delete(key);
      const code: UploadFailureCode = err instanceof UploadError ? err.code : "upload_failed";
      result.failed.push({ name: rel, code, message: getErrorMessage(err) });
      deps.logWarn?.("outputs sweep dropped a deliverable (upload failed)", {
        file: rel,
        code,
        error: getErrorMessage(err),
      });
      return;
    }
    // The bytes are stored and counted server-side: the file IS published.
    result.published.push({ name: rel, sha256: doc.sha256, size: doc.size });
    // The step is best-effort and outside the upload's failure path: an emit
    // failure must not mark a stored file as failed.
    try {
      await deps.emit(filePublishedStep(doc));
    } catch (err) {
      deps.logWarn?.("outputs sweep published a file but could not record its step", {
        file: rel,
        error: getErrorMessage(err),
      });
    }
  };

  // Bounded worker pool over a shared cursor; each entry is self-contained.
  const files = listing.files;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < files.length) {
      const file = files[cursor++]!;
      await publishEntry(file);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SWEEP_CONCURRENCY, files.length) }, () => worker()),
  );
  const leftOut = result.skipped.filter((s) => s.reason === "file_limit").length;
  if (leftOut > 0) {
    deps.logWarn?.("outputs sweep left files out at the run's file limit", {
      leftOut,
      maxFiles: deps.maxFiles,
    });
  }
  return result;
}

const OUTPUTS_DIR = "outputs";

/**
 * `outputs/` of a workspace reached through a port, listed once. The source
 * identity is the file's workspace-relative path, as
 * {@link createPortFileUploader} records it; the hash streams the bytes,
 * refused past `maxFileBytes`. Every port call carries `signal`.
 */
export function portOutputsSource(
  port: WorkspacePort,
  o: { maxFileBytes: number; signal?: AbortSignal },
): OutputsSource {
  const signal = o.signal ? { signal: o.signal } : {};
  return {
    signal: o.signal,
    async list() {
      const listing = await port.list(OUTPUTS_DIR, { recursive: true, ...signal });
      const { entries, refused } = admitListing(listing, OUTPUTS_DIR);
      return {
        files: entries
          .filter((entry) => entry.type === "file")
          .map((entry) => ({ rel: entry.path.slice(OUTPUTS_DIR.length + 1), size: entry.size })),
        truncated: listing.truncated,
        returned: listing.entries.length,
        refused,
      };
    },
    async identify(rel) {
      const path = `${OUTPUTS_DIR}/${rel}`;
      const hasher = new Bun.CryptoHasher("sha256");
      let total = 0;
      const stream = await port.read(path, { maxBytes: o.maxFileBytes, ...signal });
      for await (const chunk of stream) {
        total += chunk.byteLength;
        if (total > o.maxFileBytes) throw new Error(`${path} is over ${o.maxFileBytes} bytes`);
        hasher.update(chunk);
      }
      return { source: path, sha256: hasher.digest("hex") };
    },
  };
}

/** Where a port uploader hands a file's bytes: the platform's run-file store. */
export type PublishFileBytes = (
  file: { name: string; size: number; body: ReadableStream<Uint8Array> },
  signal?: AbortSignal,
) => Promise<PublishedFile>;

/**
 * The `publish_file` uploader of a workspace reached through a port: the file
 * is sized from `listed` when the sweep gives it, otherwise asked of the port
 * ({@link statWorkspaceFile}), refused over `maxFileBytes`, read through the
 * port (bounded to the size it announced) and handed to `publish`. Records
 * the server identity and the source identity (its workspace-relative path),
 * as {@link sweepOutputs} reads them.
 */
export function createPortFileUploader(deps: {
  port: WorkspacePort;
  publish: PublishFileBytes;
  publishedKeys: Set<string>;
  publishedSourceHashes: Map<string, string>;
  maxFileBytes: number;
}): PortFileUploader {
  return async (relPath, name, listed, signal) => {
    const size = listed?.size ?? (await statWorkspaceFile(deps.port, relPath, signal))?.size;
    if (size === undefined) {
      throw new Error(
        `'${relPath}' is not a regular file (publish_file takes a workspace-relative FILE path)`,
      );
    }
    if (size > deps.maxFileBytes) {
      throw new UploadError(
        "file_too_large",
        `'${relPath}' is ${size} bytes, over the ${deps.maxFileBytes}-byte file cap`,
      );
    }
    const source = workspaceRelativePath(relPath);
    const o = signal ? { signal } : {};
    const raw = await deps.port.read(relPath, { maxBytes: size, ...o });
    const doc = await deps.publish(
      { name: name ?? posix.basename(source), size, body: raw.pipeThrough(byteLimit(size)) },
      signal,
    );
    deps.publishedKeys.add(`${doc.sha256}:${doc.name}`);
    deps.publishedSourceHashes.set(source, doc.sha256);
    return doc;
  };
}

/** Passes bytes through, failing the stream once more than `max` have gone by. */
function byteLimit(max: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > max) {
        controller.error(new Error(`content is over the ${max} bytes it announced`));
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

/**
 * Bounds on the terminal artifacts summary, matching the server's tolerant
 * ingest contract (`RunResultSchema.artifacts`): `failed` clamped to
 * {@link MAX_ARTIFACTS_FAILED} entries and each `name`/`code` to these lengths,
 * so the two sides agree byte-for-byte.
 */
const MAX_ARTIFACTS_FAILED = 1000;
const MAX_ARTIFACT_NAME_LEN = 512;
const MAX_ARTIFACT_CODE_LEN = 64;

/**
 * The summary's name for what concerns `outputs/` as a whole rather than one
 * file: a listing that failed (`listing_failed`), one cut before its end
 * (`listing_truncated`) or entries refused as unsafe (`unsafe_name`), never
 * named one by one. No file row carries it:
 * a file row is named by the file's path under `outputs/`, which a listing
 * admits only with non-empty segments ({@link admitListing}), so it never
 * ends with `/` (a file `outputs/outputs` is the row `outputs`).
 */
const OUTPUTS_AS_A_WHOLE = `${OUTPUTS_DIR}/`;

/**
 * Reduce a {@link SweepResult} to the terminal artifacts summary persisted on
 * the run row. `failed` combines the abandoned uploads with the LOST skips
 * (`oversized` as `file_too_large`, `file_limit` as itself) and, first so the
 * cap never drops them, one entry for a listing that failed, one for a
 * listing cut before its end and one for refused entries; the other skip
 * reasons are NORMAL and excluded. A failed listing gives that one row and
 * `published: 0`: `published` counts what the sweep stored, and it stored
 * nothing (files `publish_file` stored during the run are never counted
 * there).
 * `status` is `"partial"` exactly when something may have been lost. The
 * counts reflect the FULL result; only the enumerated `failed` list is capped.
 *
 * Row names: a file's row carries its path under `outputs/` (`n96.txt`,
 * `nested/deeper/inner.txt`), where it can be found in the workspace, not
 * the basename it would have been published under; the rows about
 * `outputs/` as a whole are named exactly `outputs/`, a name no file row
 * takes ({@link OUTPUTS_AS_A_WHOLE}).
 */
export function summarizeArtifacts(result: SweepResult): RunArtifactsSummary {
  const failedAll: Array<{ name: string; code: ArtifactFailureCode }> = [
    ...(result.listingFailed
      ? [{ name: OUTPUTS_AS_A_WHOLE, code: "listing_failed" as const }]
      : []),
    ...(result.truncated ? [{ name: OUTPUTS_AS_A_WHOLE, code: "listing_truncated" as const }] : []),
    ...(result.refused > 0 ? [{ name: OUTPUTS_AS_A_WHOLE, code: "unsafe_name" as const }] : []),
    ...result.failed.map((f) => ({ name: f.name, code: f.code })),
    ...result.skipped.flatMap((s): Array<{ name: string; code: ArtifactFailureCode }> =>
      s.reason === "oversized"
        ? [{ name: s.name, code: "file_too_large" }]
        : s.reason === "file_limit"
          ? [{ name: s.name, code: "file_limit" }]
          : [],
    ),
  ];
  const failed = failedAll.slice(0, MAX_ARTIFACTS_FAILED).map((f) => ({
    name: f.name.slice(0, MAX_ARTIFACT_NAME_LEN),
    code: f.code.slice(0, MAX_ARTIFACT_CODE_LEN),
  }));
  return {
    status: failedAll.length > 0 ? "partial" : "complete",
    published: result.published.length,
    failed,
  };
}
