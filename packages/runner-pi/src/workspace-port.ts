// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The run's workspace as bytes: read, write, list. A loop whose workspace is
 * somewhere else (a sandbox) reaches it only through a {@link WorkspacePort};
 * a loop running next to its workspace directory reaches it through
 * {@link localWorkspacePort}.
 *
 * The port carries bytes and nothing else. Which paths it serves is decided
 * by whatever implements it (the workspace gateway for a sandbox), never by
 * the code that calls it: a path given to a port comes from the model or from
 * a package, and the caller hands it over as it is. Bytes coming back are
 * untrusted: a caller that buffers them caps the size first.
 */

import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { resolveSafePath } from "@appstrate/afps-runtime/resolvers";
import { localFileReader, type UploadFileReader } from "@appstrate/afps-runtime/resolvers/upload";
import { getErrorMessage } from "@appstrate/core/errors";
import { WORKSPACE_GATEWAY_LIMITS } from "@appstrate/core/sidecar-types";

/** One entry of a workspace listing. */
export interface WorkspaceEntry {
  /** Path from the workspace root, `/`-separated. */
  path: string;
  type: "file" | "dir";
  /** Size in bytes (`0` for a directory). */
  size: number;
}

/**
 * A directory's entries. `truncated`: the listing is not complete (it stopped at
 * the gateway's entry, byte, depth or time bound, met a directory it may not
 * read, or left out a path it would not accept), so an entry missing from it
 * may still exist.
 */
export interface WorkspaceListing {
  entries: WorkspaceEntry[];
  truncated: boolean;
}

/** A run's workspace, reached as bytes. Paths are relative to the workspace root (`.`). */
export interface WorkspacePort {
  /**
   * A file's bytes, or the `range` of them (`end` inclusive). With `maxBytes`,
   * a file larger than that is refused instead of read.
   */
  read(
    path: string,
    o?: { signal?: AbortSignal; range?: { start: number; end?: number }; maxBytes?: number },
  ): Promise<ReadableStream<Uint8Array>>;
  /** Create or replace a file, creating its parent directories. */
  write(
    path: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    o?: { signal?: AbortSignal },
  ): Promise<{ size: number }>;
  /**
   * The entries of a directory, every level below it with `recursive`; a
   * regular file lists as its own entry. A path that names nothing, or lies
   * below a file, lists as empty. Anything else rejects with an error naming
   * the path: a path that is, or goes through, a symlink, or names a FIFO, a
   * socket or a device (the gateway's `refused` and `not_a_directory`), a
   * path the workspace will not open (`refused`), a workspace that cannot be
   * reached (`backend_error`).
   */
  list(path: string, o?: { recursive?: boolean; signal?: AbortSignal }): Promise<WorkspaceListing>;
  /**
   * The entry at `path` alone: `null` when the path names nothing, or lies
   * below a file. It rejects as {@link list} does: an error naming the path
   * for one that exists but is neither a regular file nor a directory, is
   * refused, or cannot be reached. A port without it is asked through the
   * listing of the parent directory.
   */
  stat?(path: string, o?: { signal?: AbortSignal }): Promise<WorkspaceEntry | null>;
}

/** `path` as a port lists it: `/`-separated, without `./` or a trailing `/`. */
export function workspaceRelativePath(path: string): string {
  const normalized = posix.normalize(path.replaceAll("\\", "/"));
  return normalized === "/" ? normalized : normalized.replace(/\/$/, "");
}

const UTF8 = new TextEncoder();
/** Control and format characters (bidi overrides included), and the line separators. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/**
 * Whether a listed `path` is one a caller may use as it is: relative, in its
 * canonical form (no empty, `.` or `..` segment), free of backslashes and of
 * unprintable characters, within the gateway's path and segment bounds.
 */
function isSafeListedPath(path: unknown): path is string {
  if (typeof path !== "string" || path === "" || path.startsWith("/")) return false;
  if (path.includes("\\") || UNPRINTABLE.test(path)) return false;
  if (UTF8.encode(path).byteLength > WORKSPACE_GATEWAY_LIMITS.pathMaxBytes) return false;
  return path
    .split("/")
    .every(
      (segment) =>
        segment !== "" &&
        segment !== "." &&
        segment !== ".." &&
        UTF8.encode(segment).byteLength <= WORKSPACE_GATEWAY_LIMITS.segmentMaxBytes,
    );
}

/**
 * The entries of a listing of `dir` a caller may use, and how many it
 * refused. A listing comes from a sandbox the platform does not trust: an
 * entry is kept only when its path is safe ({@link isSafeListedPath}), lies
 * below `dir`, is not a repeat of an earlier one, and its type and size are
 * well-formed.
 */
export function admitListing(
  listing: WorkspaceListing,
  dir: string,
): { entries: WorkspaceEntry[]; refused: number } {
  const base = workspaceRelativePath(dir);
  const prefix = base === "." ? "" : `${base}/`;
  const seen = new Set<string>();
  const entries: WorkspaceEntry[] = [];
  let refused = 0;
  for (const entry of listing.entries) {
    const ok =
      isSafeListedPath(entry.path) &&
      entry.path.startsWith(prefix) &&
      !seen.has(entry.path) &&
      (entry.type === "file" || entry.type === "dir") &&
      Number.isSafeInteger(entry.size) &&
      entry.size >= 0;
    if (!ok) {
      refused++;
      continue;
    }
    seen.add(entry.path);
    entries.push({ path: entry.path, type: entry.type, size: entry.size });
  }
  return { entries, refused };
}

/**
 * The regular file at `path`, or `null` when there is none. Asked of the
 * port's `stat` when it has one; otherwise found in the listing of the parent
 * directory, and a listing that stopped before naming it is an error, not an
 * absence. A failed listing of the parent is reported under `path`, the one
 * the caller asked about; an abort propagates as it is.
 */
export async function statWorkspaceFile(
  port: WorkspacePort,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceEntry | null> {
  const target = workspaceRelativePath(path);
  const o = signal ? { signal } : {};
  if (port.stat) {
    const entry = await port.stat(target, o);
    if (!entry) return null;
    const [admitted] = admitListing({ entries: [entry], truncated: false }, ".").entries;
    return admitted?.type === "file" && admitted.path === target ? admitted : null;
  }
  const dir = posix.dirname(target);
  const listing = await port.list(dir, o).catch((err: unknown) => {
    if (signal?.aborted) throw err;
    throw new Error(`could not look up ${JSON.stringify(path)}: ${getErrorMessage(err)}`);
  });
  const { entries } = admitListing(listing, dir);
  const found = entries.find((e) => e.type === "file" && e.path === target);
  if (found || !listing.truncated) return found ?? null;
  throw new Error(
    `could not tell whether ${JSON.stringify(path)} is a file: the listing of ` +
      `${JSON.stringify(dir)} was cut after ${listing.entries.length} entries`,
  );
}

/** The file arguments of `api_call` and `api_upload`, read through a port. */
export function portFileReader(port: WorkspacePort): UploadFileReader {
  return {
    async stat(path, signal) {
      const entry = await statWorkspaceFile(port, path, signal);
      if (!entry) throw new Error(`no file at ${JSON.stringify(path)}`);
      return { size: entry.size };
    },
    read: (path, o) => port.read(path, o),
  };
}

/**
 * A workspace directory of this machine, as a port.
 * A read takes the rule of the file arguments (`resolveSafeFile`: the
 * workspace and the shared scratch roots, no symlink); a write lands inside
 * the workspace only, refusing any symlink on the way ({@link writeConfined});
 * a listing or a stat answers as the gateway does ({@link localLookup}), and a
 * listing names the regular files and directories below, never what a
 * symlink points to.
 */
export function localWorkspacePort(workspace: string): WorkspacePort {
  const files = localFileReader(workspace);
  return {
    read: files.read,
    async write(path, body, o) {
      const abs = await resolveSafePath(workspace, path);
      const bytes = body instanceof Uint8Array ? body : await new Response(body).bytes();
      await writeConfined(workspace, abs, bytes, o?.signal);
      return { size: bytes.byteLength };
    },
    async list(path, o) {
      const found = await localLookup(workspace, path, "list");
      if (!found) return { entries: [], truncated: false };
      const { root, abs: dir, entry: self } = found;
      if (self.type === "file") return { entries: [self], truncated: false };
      const names = await readdir(dir, { recursive: o?.recursive ?? false });
      const entries: WorkspaceEntry[] = [];
      for (const name of names) {
        const entry = await localEntry(root, join(dir, name));
        if (!entry) continue;
        if (entries.length >= WORKSPACE_GATEWAY_LIMITS.listMaxEntries) {
          return { entries, truncated: true };
        }
        entries.push(entry);
      }
      return { entries, truncated: false };
    },
    stat: async (path) => (await localLookup(workspace, path, "stat"))?.entry ?? null,
  };
}

/**
 * What `path` names in a local workspace, by the {@link WorkspacePort}
 * contract: its entry, or `null` when it names nothing or lies below a file;
 * an error naming the path when it resolves outside the allowed roots, is or
 * goes through a symlink, or names neither a regular file nor a directory.
 */
async function localLookup(
  workspace: string,
  path: string,
  op: "list" | "stat",
): Promise<{ root: string; abs: string; entry: WorkspaceEntry } | null> {
  const failed = (why: string) =>
    new Error(`workspace ${op} of ${JSON.stringify(path)} failed: ${why}`);
  const absent = (err: unknown) => {
    const code = (err as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "RESOLVER_PATH_OUTSIDE_ALLOWED_ROOTS") {
      throw failed("refused (the path resolves outside the workspace)");
    }
    throw failed(getErrorMessage(err));
  };
  const root = await realpath(workspace);
  const abs = await resolveSafePath(workspace, path).catch(absent);
  if (abs === null) return null;
  // A path that resolves elsewhere than it reads went through a symlink.
  if (abs !== resolve(root, path)) {
    throw failed("refused (the path is, or goes through, a symlink: the port does not follow it)");
  }
  const st = await lstat(abs).catch(absent);
  if (!st) return null;
  if (!st.isFile() && !st.isDirectory()) {
    throw failed(
      "not_a_directory (it is a FIFO, a socket or a device: the port lists and reads regular files and directories only)",
    );
  }
  return { root, abs, entry: toEntry(root, abs, st) };
}

/** The entry of `abs` as a listing names it, `null` for what is neither a regular file nor a directory. */
async function localEntry(root: string, abs: string): Promise<WorkspaceEntry | null> {
  const st = await lstat(abs).catch(() => null);
  if (!st || (!st.isFile() && !st.isDirectory())) return null;
  return toEntry(root, abs, st);
}

function toEntry(root: string, abs: string, st: Stats): WorkspaceEntry {
  return {
    path: relative(root, abs).split(sep).join("/"),
    type: st.isFile() ? "file" : "dir",
    size: st.isFile() ? st.size : 0,
  };
}

/**
 * Write `bytes` to `abs` while refusing any symlink escape.
 *
 * `resolveSafePath` confines the *logical* path to the workspace and the
 * shared scratch roots, but a symlink at (or above) the target can still
 * redirect the write. Two floors close that hole:
 *
 *   1. Before creating anything, `realpath` the nearest existing ancestor of
 *      the parent and confirm it is inside the workspace root (a write never
 *      lands in a scratch root, nor through a symlinked directory leading
 *      out). The parent is re-checked after `mkdir`.
 *   2. Open the final path with `O_NOFOLLOW`, so the open fails with `ELOOP`
 *      when the final component is itself a symlink. An `lstat` pre-check
 *      gives a clearer error for the common already-exists case.
 *
 * `O_NOFOLLOW` covers the final component only: an intermediate directory
 * swapped for a symlink between the check and the open stays out of reach
 * without `openat2(RESOLVE_BENEATH)`, which Bun does not expose.
 */
async function writeConfined(
  workspace: string,
  abs: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  const parent = dirname(abs);
  // Realpath both sides: a workspace under a symlink (macOS `/var`) is no escape.
  const root = await realpath(workspace);
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const assertInside = (real: string) => {
    if (real !== root && !real.startsWith(rootPrefix)) {
      throw new Error("refusing to write — target directory is outside the workspace");
    }
  };

  let existing = parent;
  for (;;) {
    try {
      assertInside(await realpath(existing));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || dirname(existing) === existing) {
        throw err;
      }
      existing = dirname(existing);
    }
  }
  signal?.throwIfAborted();
  await mkdir(parent, { recursive: true });
  assertInside(await realpath(parent));

  try {
    if ((await lstat(abs)).isSymbolicLink()) {
      throw new Error("refusing to write — target path is a symlink");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  signal?.throwIfAborted();
  const handle = await open(
    abs,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
    0o644,
  );
  try {
    // Opening with O_TRUNC commits the replacement; complete it even if the signal now aborts.
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
}
