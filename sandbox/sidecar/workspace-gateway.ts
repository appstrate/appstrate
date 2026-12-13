// SPDX-License-Identifier: Apache-2.0

/**
 * The workspace gateway: `GET`/`PUT /workspace/file` and `GET /workspace/list`, the platform's
 * file access to the run's workspace.
 *
 * Every request goes through {@link resolveWorkspacePath}, the one path rule, before any backend
 * sees it: relative, `/`-separated, no `..`, no NUL, bounded in bytes and depth. The backend then
 * keeps the resolution inside the root against a workspace that model code changes concurrently:
 *
 * - `docker-archive`: reads and writes through the engine's archive API on the holder container;
 *   the sidecar never opens a file of the workspace. A final symlink comes back as a symlink entry
 *   and is refused. A path that crosses a link planted in the volume is confined by the engine:
 *   Docker Engine 29.7 and newer resolve it inside the volume, possibly at another path of the
 *   volume, which the runner could have written anyway; an older engine writes an archive entry
 *   through a link out of its destination, and the platform refuses to initialise the Docker
 *   sandbox backend on one (`engine-confinement-probe.ts`). Listings walk the sidecar's read-only mount of the volume
 *   ({@link SIDECAR_WORKSPACE_PIN_PATH}) as the `local` backend walks its root: names, types and
 *   sizes, never a file's content, so a listing costs what the entries it answers cost, whatever
 *   the size of a file beside them.
 * - `local`: a directory of the sidecar's filesystem. On Linux each step opens the next component
 *   relative to the previous one's file descriptor (`/proc/self/fd/<fd>/<name>`, `O_NOFOLLOW`), so
 *   a component swapped for a symlink between two requests or mid-walk is never followed. A file
 *   with more than one hard link is refused, and so is anything that is not a regular file (a
 *   FIFO, a device), without ever blocking on it. Without `/proc` (a developer's macOS) the walk
 *   checks each component with `lstat` instead, which a concurrent swap can race.
 *
 * A directory or a file the sidecar may not open, search or write (`EACCES`, `EPERM`: one the
 * runner made private) is `refused`, whether it is the target or a directory on the way to it. A
 * listing that meets one below its target leaves it out and answers `truncated`.
 *
 * A listing reads one directory at a time (`opendir`) and stops at the first bound it reaches:
 * {@link WORKSPACE_GATEWAY_LIMITS.listMaxEntries} entries, `maxDepth` levels,
 * {@link WORKSPACE_GATEWAY_LIMITS.listMaxMillis}, or the request going away. It answers files and
 * directories; a symlink, a FIFO, a socket or a device is skipped, never followed and never opened.
 *
 * Bytes stream on both backends, both ways: a read sends the file as it arrives, a write sends the
 * request body on as it is received. The memory of one request is a chunk, whatever the file size.
 */

import { constants as fsConstants, realpathSync, statSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  rm,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import type { Hono } from "hono";
import {
  RUNNER_USER,
  SIDECAR_WORKSPACE_PIN_PATH,
  WORKSPACE_GATEWAY_LIMITS,
  type SidecarWorkspace,
  type WorkspaceGatewayErrorCode,
  type WorkspaceGatewayFailure,
  type WorkspaceListEntry,
  type WorkspaceListResponse,
  type WorkspaceWriteResponse,
} from "@appstrate/core/sidecar-types";
import {
  ustarHeader,
  ustarPadding,
  USTAR_END_OF_ARCHIVE_BYTES,
  type UstarEntry,
} from "@appstrate/core/ustar";
import { TarStreamReader } from "./tar-reader.ts";
import { dockerEngineFetch, type EngineFetch } from "./docker-engine.ts";
import { logger } from "./logger.ts";

type Limits = { readonly [K in keyof typeof WORKSPACE_GATEWAY_LIMITS]: number };

// ─── The path rule ───────────────────────────────────────────────────────────

export type WorkspacePath =
  { ok: true; segments: string[]; relative: string } | { ok: false; reason: string };

/**
 * THE path rule of the gateway. `raw` is a path relative to the workspace root. Refused: a missing
 * or non-string value, NUL, a leading `/` (absolute), a `..` segment, a segment longer than
 * `NAME_MAX`, a path longer than {@link WORKSPACE_GATEWAY_LIMITS.pathMaxBytes} or deeper than
 * `maxDepth`. `.` and empty segments are dropped. The root itself (`""`, `"."`) is accepted only
 * when `allowRoot` is set (listing).
 */
export function resolveWorkspacePath(
  raw: unknown,
  options: { allowRoot: boolean },
  limits: Pick<Limits, "pathMaxBytes" | "segmentMaxBytes" | "maxDepth"> = WORKSPACE_GATEWAY_LIMITS,
): WorkspacePath {
  if (typeof raw !== "string") return { ok: false, reason: "path is required" };
  const encoder = new TextEncoder();
  if (encoder.encode(raw).length > limits.pathMaxBytes) {
    return { ok: false, reason: `path exceeds ${limits.pathMaxBytes} bytes` };
  }
  if (raw.includes("\0")) return { ok: false, reason: "path contains NUL" };
  if (raw.startsWith("/")) return { ok: false, reason: "path must be relative" };
  const segments: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return { ok: false, reason: "path must not contain '..'" };
    if (encoder.encode(segment).length > limits.segmentMaxBytes) {
      return { ok: false, reason: `path segment exceeds ${limits.segmentMaxBytes} bytes` };
    }
    segments.push(segment);
  }
  if (segments.length > limits.maxDepth) {
    return { ok: false, reason: `path deeper than ${limits.maxDepth}` };
  }
  if (segments.length === 0 && !options.allowRoot) {
    return { ok: false, reason: "path names the workspace root" };
  }
  return { ok: true, segments, relative: segments.join("/") };
}

// ─── Backends ────────────────────────────────────────────────────────────────

/** Why an operation did not complete: the codes a backend answers, of the gateway's failure codes. */
type WorkspaceFailure = Exclude<
  WorkspaceGatewayErrorCode,
  "no_workspace" | "invalid_path" | "invalid_query" | "length_required" | "workspace_busy"
>;

/** Bytes `start` to `end` of a file, both included; `end` = `start - 1` is no byte. */
export interface ByteRange {
  start: number;
  end: number;
}

/** A file the gateway opened for reading. */
export interface WorkspaceFile {
  size: number;
  /** `range` of the file (all of it when absent), streamed as it is read. Called once. */
  stream(range?: ByteRange): ReadableStream<Uint8Array>;
  /** Release the file without reading it. */
  discard(): Promise<void>;
}

/**
 * What a write stores, read from `stream` as it arrives: exactly `size` bytes, or, when `size` is
 * `null` (a body sent without a length), what the stream carries, at most the file cap.
 */
export interface WriteBody {
  size: number | null;
  stream: ReadableStream<Uint8Array>;
}

export type ReadOutcome =
  { ok: true; file: WorkspaceFile } | { ok: false; failure: WorkspaceFailure };
export type WriteOutcome = { ok: true; size: number } | { ok: false; failure: WorkspaceFailure };
export type ListOutcome =
  { ok: true; listing: WorkspaceListResponse } | { ok: false; failure: WorkspaceFailure };

/** `signal`: the request's; aborting it stops the backend's work and its engine calls. */
export interface WorkspaceBackend {
  /** The file, refused past `fileMaxBytes` without reading it. */
  read(segments: readonly string[], signal?: AbortSignal): Promise<ReadOutcome>;
  /** Create or replace the file, creating missing parent directories. */
  write(segments: readonly string[], body: WriteBody, signal?: AbortSignal): Promise<WriteOutcome>;
  list(segments: readonly string[], recursive: boolean, signal?: AbortSignal): Promise<ListOutcome>;
}

/** Modes of what a `docker-archive` write creates: the runner owns it. */
const FILE_MODE = 0o644;
const DIR_MODE = 0o755;
/**
 * Modes of what a `local` write creates: the workspace is shared through its group (the root is
 * setgid, so the group carries down), and what the sidecar creates is the group's to change.
 * Set with `chmod` after the creation, so the process umask does not narrow them.
 */
const LOCAL_FILE_MODE = 0o660;
const LOCAL_DIR_MODE = 0o2770;

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The body of a write ended before its declared size, or carried more. */
class IncompleteBody extends Error {
  constructor() {
    super("request body does not match its declared length");
  }
}

/** A body sent without a length carried more than the file cap. */
class BodyTooLarge extends Error {
  constructor() {
    super("request body is larger than the file cap");
  }
}

/**
 * The chunks of `body`: a stream that fails throws {@link IncompleteBody}, and so does one that
 * ends short of its declared size or runs past it; one without a declared size that runs past
 * `maxBytes` throws {@link BodyTooLarge}. `stop` cancels what is left of it.
 */
function checkedBody(
  body: WriteBody,
  maxBytes: number,
): {
  next(): Promise<Uint8Array | null>;
  stop(): Promise<void>;
} {
  const reader = body.stream.getReader();
  let seen = 0;
  return {
    async next() {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        throw new IncompleteBody();
      }
      if (chunk.done) {
        if (body.size !== null && seen !== body.size) throw new IncompleteBody();
        return null;
      }
      seen += chunk.value.length;
      if (body.size === null) {
        if (seen > maxBytes) throw new BodyTooLarge();
      } else if (seen > body.size) {
        throw new IncompleteBody();
      }
      return chunk.value;
    },
    stop: () => reader.cancel().catch(() => {}),
  };
}

/** The failure a body error stands for, or `null` for any other error. */
function bodyFailure(err: unknown): WorkspaceFailure | null {
  if (err instanceof IncompleteBody) return "incomplete_body";
  if (err instanceof BodyTooLarge) return "too_large";
  return null;
}

/** The header a `HEAD` on the archive API states the path in (base64 JSON, Go's `PathStat`). */
const PATH_STAT_HEADER = "x-docker-container-path-stat";
/** Bits of Go's `os.FileMode`: `ModeDir` and `ModeSymlink`. */
const GO_MODE_DIR_BIT = 31;
const GO_MODE_SYMLINK_BIT = 27;

/** The `mode` of a path-stat header, or `null` when there is none to read. */
function statMode(header: string | null): number | null {
  if (!header) return null;
  try {
    const mode = (JSON.parse(atob(header)) as { mode?: unknown }).mode;
    return typeof mode === "number" ? mode : null;
  } catch {
    return null;
  }
}

function trimRoot(root: string): string {
  return root.length > 1 ? root.replace(/\/+$/, "") : root;
}

/**
 * The `docker-archive` backend. `engine` answers Docker Engine API paths (injectable for tests).
 *
 * Every engine call carries the request's signal. `engine` is {@link dockerEngineFetch} in the
 * sidecar: it streams both ways and opens a connection per call.
 *
 * A write emits, before the file, only the parent directories that do not exist, each parent
 * checked from the top with a `HEAD` on the archive path: an existing directory keeps its owner,
 * mode and times, and a parent that is a symlink is refused (`HEAD` states the last component
 * without following it). That check refuses what it can see and is not the guarantee: a link
 * swapped in between it and the write is the engine's to confine, which Docker Engine 29.7 and
 * newer do, and the platform refuses an engine that does not when it initialises the Docker sandbox
 * backend. What it creates is owned by {@link RUNNER_USER}, a file `0644` and a
 * directory `0755`, dated now. An overwrite resets the file's mode to `0644`: the archive states
 * the mode it extracts, and carrying the old one over would need a stat that a concurrent `chmod`
 * can race.
 *
 * A listing walks `listing.root` (the sidecar's read-only mount of the volume by default), with
 * the descriptor walk when `listing.procfs` (default: whether `/proc/self/fd` exists).
 */
export function createDockerArchiveBackend(
  workspace: { container: string; root: string },
  engine: EngineFetch,
  limits: Limits = WORKSPACE_GATEWAY_LIMITS,
  listing: { root: string; procfs?: boolean } = { root: SIDECAR_WORKSPACE_PIN_PATH },
): WorkspaceBackend {
  const tree = localTree(listing.root, listing.procfs ?? existsDir("/proc/self/fd"));
  const root = trimRoot(workspace.root);
  const container = encodeURIComponent(workspace.container);
  const archivePath = (segments: readonly string[]) =>
    `/containers/${container}/archive?path=${encodeURIComponent(
      segments.length === 0 ? root : `${root}/${segments.join("/")}`,
    )}`;
  const call = async (
    op: string,
    path: string,
    init: RequestInit,
  ): Promise<Response | { failure: WorkspaceFailure }> => {
    try {
      return await engine(path, init);
    } catch (err) {
      if (!(init.signal?.aborted ?? false)) {
        logger.warn("workspace gateway: engine unreachable", {
          op,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return { failure: "backend_error" };
    }
  };

  const failed = async (res: Response, op: string): Promise<WorkspaceFailure> => {
    if (res.status === 404) return "not_found";
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    if (/no space left on device/i.test(detail)) return "workspace_full";
    if (/cannot overwrite|not a directory/i.test(detail)) return "conflict";
    if (res.status === 403) return "refused";
    logger.warn("workspace gateway: engine refused", { op, status: res.status, detail });
    return "backend_error";
  };

  const owned = (path: string, type: UstarEntry["type"], mtime: number) => ({
    path,
    type,
    mode: type === "directory" ? DIR_MODE : FILE_MODE,
    uid: RUNNER_USER.uid,
    gid: RUNNER_USER.gid,
    mtime,
  });

  /**
   * How many leading segments of the parents exist, each a directory, or why the write stops: a
   * parent that is a symlink is refused (the engine would follow it), one that is not a directory
   * is a conflict.
   */
  const existingDepth = async (
    segments: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<number | { failure: WorkspaceFailure }> => {
    for (let depth = 1; depth < segments.length; depth++) {
      const res = await call("write", archivePath(segments.slice(0, depth)), {
        method: "HEAD",
        ...(signal ? { signal } : {}),
      });
      if (!(res instanceof Response)) return res;
      if (res.status === 404) return depth - 1;
      if (!res.ok) return { failure: await failed(res, "write") };
      const mode = statMode(res.headers.get(PATH_STAT_HEADER));
      if (mode === null) return { failure: "backend_error" };
      if (((mode >>> GO_MODE_SYMLINK_BIT) & 1) === 1) return { failure: "refused" };
      if (((mode >>> GO_MODE_DIR_BIT) & 1) === 0) return { failure: "conflict" };
    }
    return segments.length - 1;
  };

  /** PUT one archive at the root: `head`, then `content`'s bytes and the archive's end. */
  const putArchive = (
    head: Uint8Array,
    size: number,
    content: { next(): Promise<Uint8Array | null> } | null,
    signal: AbortSignal | undefined,
  ) => {
    const tail = new Uint8Array(ustarPadding(size).length + USTAR_END_OF_ARCHIVE_BYTES);
    let started = false;
    const archive = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (!started) {
            started = true;
            controller.enqueue(head);
            return;
          }
          const chunk = content ? await content.next() : null;
          if (chunk === null) {
            controller.enqueue(tail);
            controller.close();
          } else {
            controller.enqueue(chunk);
          }
        },
      },
      { highWaterMark: 0 },
    );
    return call("write", `${archivePath([])}&noOverwriteDirNonDir=true`, {
      method: "PUT",
      headers: {
        "content-type": "application/x-tar",
        "content-length": String(head.length + size + tail.length),
      },
      body: archive,
      ...(signal ? { signal } : {}),
    });
  };

  /** A write whose size is known, its body streamed into the archive the engine extracts. */
  const writeSized = async (
    segments: readonly string[],
    body: { size: number; stream: ReadableStream<Uint8Array> },
    signal: AbortSignal | undefined,
  ): Promise<WriteOutcome> => {
    const known = await existingDepth(segments, signal);
    if (typeof known !== "number") {
      await body.stream.cancel().catch(() => {});
      return { ok: false, ...known };
    }
    const now = Math.floor(Date.now() / 1000);
    const target = segments.join("/");
    const parents = [];
    for (let depth = known + 1; depth < segments.length; depth++) {
      parents.push(
        ustarHeader(owned(segments.slice(0, depth).join("/"), "directory", now), 0, {
          longPaths: "pax",
        }),
      );
    }
    const fileHeader = (size: number) =>
      ustarHeader(owned(target, "file", now), size, { longPaths: "pax" });
    const bytes = checkedBody(body, limits.fileMaxBytes);
    let cut = false;
    const content = {
      next: () =>
        bytes.next().catch((err: unknown) => {
          if (err instanceof IncompleteBody) cut = true;
          throw err;
        }),
    };
    const res = await putArchive(
      concat([...parents, fileHeader(body.size)]),
      body.size,
      content,
      signal,
    );
    // Whether the body failed while the engine was reading it, before what is left is dropped:
    // the engine may answer before it has read the whole body, and nothing more is sent then.
    const bodyCut = cut;
    await bytes.stop();
    // The archive API deletes nothing: a file the extraction left cut short is emptied, without
    // the request's signal (the request may be gone), which also gives the space back.
    const empty = async () => {
      const emptied = await putArchive(fileHeader(0), 0, null, undefined);
      if (emptied instanceof Response) await emptied.body?.cancel().catch(() => {});
    };
    if (res instanceof Response && !res.ok) {
      const failure = await failed(res, "write");
      if (failure === "workspace_full") await empty();
      return { ok: false, failure };
    }
    if (bodyCut) {
      await empty();
      return { ok: false, failure: "incomplete_body" };
    }
    if (!(res instanceof Response)) return { ok: false, ...res };
    await res.body?.cancel().catch(() => {});
    return { ok: true, size: body.size };
  };

  return {
    async read(segments, signal) {
      const res = await call("read", archivePath(segments), signal ? { signal } : {});
      if (!(res instanceof Response)) return { ok: false, ...res };
      if (!res.ok || !res.body) return { ok: false, failure: await failed(res, "read") };
      const tar = new TarStreamReader(res.body);
      let entry;
      try {
        entry = await tar.next();
      } catch {
        entry = null;
      }
      const refuse = async (failure: WorkspaceFailure): Promise<ReadOutcome> => {
        await tar.cancel();
        return { ok: false, failure };
      };
      if (entry === null) return refuse("backend_error");
      if (entry.type === "symlink" || entry.type === "hardlink") return refuse("refused");
      if (entry.type !== "file") return refuse("not_a_file");
      if (entry.size > limits.fileMaxBytes) return refuse("too_large");
      const size = entry.size;
      return {
        ok: true,
        file: {
          size,
          stream: (range) => tar.content(range?.start ?? 0, range?.end ?? size - 1),
          discard: () => tar.cancel(),
        },
      };
    },

    async write(segments, body, signal) {
      if (body.size !== null) return writeSized(segments, { ...body, size: body.size }, signal);
      const spooled = await spool(body, limits.fileMaxBytes);
      if (!spooled.ok) return spooled;
      try {
        return await writeSized(
          segments,
          { size: spooled.size, stream: fileStream(spooled.file, 0, spooled.size - 1) },
          signal,
        );
      } finally {
        await spooled.remove();
      }
    },

    list(segments, recursive, signal) {
      // The volume is mounted there for the sidecar's whole life: its absence is the launch's.
      if (!existsDir(listing.root)) {
        logger.warn("workspace gateway: the workspace mount to list is missing", {
          root: listing.root,
        });
        return Promise.resolve({ ok: false, failure: "backend_error" });
      }
      return listTree(tree, segments, recursive, limits, signal);
    },
  };
}

function errnoOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** The sidecar may not open, search or write it: a directory or a file the runner made private. */
function isDenied(err: unknown): boolean {
  const code = errnoOf(err);
  return code === "EACCES" || code === "EPERM";
}

function failureOfErrno(err: unknown, missingParent: WorkspaceFailure): WorkspaceFailure {
  const code = errnoOf(err);
  if (code === "ENOENT") return missingParent;
  if (code === "ELOOP" || code === "EMLINK" || isDenied(err)) return "refused";
  if (code === "ENOTDIR" || code === "EEXIST" || code === "EISDIR") return "conflict";
  // A FIFO with no reader refuses a non-blocking open for writing.
  if (code === "ENXIO") return "not_a_file";
  if (code === "ENOSPC" || code === "EDQUOT") return "workspace_full";
  return "backend_error";
}

class Refusal extends Error {
  constructor(readonly failure: WorkspaceFailure) {
    super(failure);
  }
}

/**
 * Every open of the local backend. `O_NONBLOCK`: opening a FIFO or a device never waits on it,
 * and what is not a regular file (or a directory, for a walk step) is then refused from its
 * descriptor. On a regular file or a directory the flag changes nothing, so it stays set.
 */
const O_NOWAIT = fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
const O_DIR_NOFOLLOW = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | O_NOWAIT;

/** Bytes one read of a local file moves. */
const LOCAL_READ_CHUNK = 64 * 1024;

/** Bytes `start` to `end` of an open file, read as the consumer pulls them; closes it at the end. */
/** Write every chunk of `bytes` into `file` from its start; resolves to how many there were. */
async function writeChunks(
  file: FileHandle,
  bytes: { next(): Promise<Uint8Array | null> },
): Promise<number> {
  let offset = 0;
  for (let chunk = await bytes.next(); chunk !== null; chunk = await bytes.next()) {
    let written = 0;
    while (written < chunk.length) {
      const { bytesWritten } = await file.write(
        chunk,
        written,
        chunk.length - written,
        offset + written,
      );
      written += bytesWritten;
    }
    offset += chunk.length;
  }
  return offset;
}

/**
 * A body sent without a length, written to a file of the sidecar's own (under `os.tmpdir()`, in
 * the sidecar container's writable layer: disk, not memory) so that its size is known before the
 * archive's header states it. It holds at most `maxBytes` (the file cap): past it, or when the
 * body fails, the file is removed and the failure answered. `remove()` deletes it once the write
 * is done, whatever its outcome. The gateway admits `transfersMax` transfers at once, so the
 * sidecar's disk holds at most `transfersMax × fileMaxBytes` of spool.
 */
async function spool(
  body: WriteBody,
  maxBytes: number,
): Promise<
  | { ok: true; file: FileHandle; size: number; remove(): Promise<void> }
  | { ok: false; failure: WorkspaceFailure }
> {
  const bytes = checkedBody(body, maxBytes);
  let dir: string | undefined;
  let file: FileHandle | undefined;
  const remove = async () => {
    await file?.close().catch(() => {});
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  try {
    dir = await mkdtemp(join(tmpdir(), "appstrate-workspace-spool-"));
    file = await open(join(dir, "body"), "w+", 0o600);
    const size = await writeChunks(file, bytes);
    return { ok: true, file, size, remove };
  } catch (err) {
    await bytes.stop();
    await remove();
    const failure = bodyFailure(err);
    if (failure !== null) return { ok: false, failure };
    logger.warn("workspace gateway: could not spool a write", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, failure: "backend_error" };
  }
}

function fileStream(file: FileHandle, start: number, end: number): ReadableStream<Uint8Array> {
  let position = start;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await file.close().catch(() => {});
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (position > end) {
            controller.close();
            await close();
            return;
          }
          const chunk = new Uint8Array(Math.min(LOCAL_READ_CHUNK, end - position + 1));
          const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
          if (bytesRead === 0) throw new Error("file shrank while it was read");
          position += bytesRead;
          controller.enqueue(chunk.subarray(0, bytesRead));
        } catch (err) {
          controller.error(err);
          await close();
        }
      },
      cancel: close,
    },
    { highWaterMark: 0 },
  );
}

/**
 * Does `root` hold the sidecar's workspace pin ({@link SIDECAR_WORKSPACE_PIN_PATH}), or lie
 * inside it? Checked on the path as given and as it resolves.
 */
export function rootReachesWorkspacePin(root: string): boolean {
  const given = resolvePath(root);
  let real = given;
  try {
    real = realpathSync(given);
  } catch {
    // A root that does not exist yet resolves to itself.
  }
  const pin = SIDECAR_WORKSPACE_PIN_PATH;
  return [given, real].some(
    (path) =>
      path === "/" || path === pin || path.startsWith(`${pin}/`) || pin.startsWith(`${path}/`),
  );
}

/** Directories below a root, opened one component at a time, never through a symlink. */
interface LocalTree {
  /**
   * Run `body` on the directory `segments` names (a path `body` joins names to), creating what is
   * missing when `create`. A failure, thrown or a {@link Refusal}, is answered as one; `missing`
   * is the failure of a component that does not exist.
   */
  withDir<T>(
    segments: readonly string[],
    create: boolean,
    missing: WorkspaceFailure,
    body: (dir: string) => Promise<T>,
  ): Promise<T | { ok: false; failure: WorkspaceFailure }>;
  /** Whether a directory is walked through its descriptor (`/proc/self/fd`). */
  procfs: boolean;
}

/**
 * The walk below `root`. With `procfs`, each step opens the next component relative to the
 * previous one's descriptor, `O_NOFOLLOW`; without it, each component is checked with `lstat`.
 */
function localTree(root: string, procfs: boolean): LocalTree {
  /** Open the directory `segments` names, one component at a time, never following a symlink. */
  async function openDir(
    segments: readonly string[],
    create: boolean,
  ): Promise<{ path: string; close: () => Promise<void> }> {
    if (procfs) {
      let handle = await open(root, O_DIR_NOFOLLOW);
      try {
        for (const segment of segments) {
          const next = `/proc/self/fd/${handle.fd}/${segment}`;
          let child;
          try {
            child = await open(next, O_DIR_NOFOLLOW);
          } catch (err) {
            let cause = err;
            // Linux answers `ENOTDIR` before `ELOOP` for a symlink opened `O_DIRECTORY`. Looked at
            // again: gone is missing, a file is a conflict, and a symlink, or a directory again
            // (swapped under the walk), is refused.
            if (errnoOf(err) === "ENOTDIR") {
              const now = await lstat(next).catch((gone: unknown) => gone as Error);
              if (now instanceof Error) cause = now;
              else if (now.isSymbolicLink() || now.isDirectory()) throw new Refusal("refused");
            }
            if (errnoOf(cause) !== "ENOENT" || !create) throw cause;
            const made = await mkdir(next, { mode: LOCAL_DIR_MODE }).then(
              () => true,
              (mkErr: unknown) => {
                if (errnoOf(mkErr) !== "EEXIST") throw mkErr;
                return false;
              },
            );
            child = await open(next, O_DIR_NOFOLLOW);
            if (made) await child.chmod(LOCAL_DIR_MODE);
          }
          await handle.close();
          handle = child;
        }
      } catch (err) {
        await handle.close().catch(() => {});
        throw err;
      }
      const pinned = handle;
      return { path: `/proc/self/fd/${pinned.fd}`, close: () => pinned.close() };
    }
    let current = root;
    for (const segment of segments) {
      current = join(current, segment);
      let info;
      try {
        info = await lstat(current);
      } catch (err) {
        if (errnoOf(err) !== "ENOENT" || !create) throw err;
        await mkdir(current, { mode: LOCAL_DIR_MODE });
        // Through a descriptor opened `O_NOFOLLOW`: a link swapped in since is not followed.
        const made = await open(current, O_DIR_NOFOLLOW);
        try {
          await made.chmod(LOCAL_DIR_MODE);
        } finally {
          await made.close();
        }
        info = await lstat(current);
      }
      if (info.isSymbolicLink()) throw new Refusal("refused");
      if (!info.isDirectory()) throw new Refusal("conflict");
    }
    return { path: current, close: async () => {} };
  }

  async function withDir<T>(
    segments: readonly string[],
    create: boolean,
    missing: WorkspaceFailure,
    body: (dir: string) => Promise<T>,
  ): Promise<T | { ok: false; failure: WorkspaceFailure }> {
    let dir;
    try {
      dir = await openDir(segments, create);
    } catch (err) {
      return {
        ok: false,
        failure: err instanceof Refusal ? err.failure : failureOfErrno(err, missing),
      };
    }
    try {
      return await body(dir.path);
    } catch (err) {
      return {
        ok: false,
        failure: err instanceof Refusal ? err.failure : failureOfErrno(err, missing),
      };
    } finally {
      await dir.close().catch(() => {});
    }
  }

  return { withDir, procfs };
}

/**
 * The `local` backend. `procfs` (default: whether `/proc/self/fd` exists) selects the
 * descriptor-relative walk; tests pass `false` to exercise the `lstat` walk on Linux. A root that
 * holds the sidecar's workspace pin is refused: this backend reads and writes files, and the pin
 * is only ever listed, by the `docker-archive` backend.
 *
 * A write creates what is missing with mode `2770` (directories) and `0660` (a new file): owned by
 * the sidecar's user, in the group the directory above carries (the workspace's, under a setgid
 * root), writable by that group and by nobody else. An existing directory is left as it is, and
 * an overwritten file keeps its mode.
 */
export function createLocalBackend(
  workspace: { root: string },
  options: { procfs?: boolean } = {},
  limits: Limits = WORKSPACE_GATEWAY_LIMITS,
): WorkspaceBackend {
  if (rootReachesWorkspacePin(workspace.root)) {
    throw new Error(`workspace root ${workspace.root} holds ${SIDECAR_WORKSPACE_PIN_PATH}`);
  }
  const tree = localTree(trimRoot(workspace.root), options.procfs ?? existsDir("/proc/self/fd"));
  const { withDir } = tree;

  /** Open `name` in `dir` without blocking, and refuse it unless it is a regular, single-link file. */
  async function openFile(dir: string, name: string, flags: number): Promise<FileHandle> {
    const file = await open(join(dir, name), flags | O_NOWAIT);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Refusal("not_a_file");
      if (info.nlink > 1) throw new Refusal("refused");
      return file;
    } catch (err) {
      await file.close().catch(() => {});
      throw err;
    }
  }

  return {
    read(segments) {
      const name = segments[segments.length - 1]!;
      return withDir(segments.slice(0, -1), false, "not_found", async (dir) => {
        const file = await openFile(dir, name, fsConstants.O_RDONLY);
        const { size } = await file.stat();
        if (size > limits.fileMaxBytes) {
          await file.close();
          return { ok: false, failure: "too_large" } as const;
        }
        return {
          ok: true,
          file: {
            size,
            stream: (range) => fileStream(file, range?.start ?? 0, range?.end ?? size - 1),
            discard: () => file.close().catch(() => {}),
          },
        } as const;
      });
    },

    async write(segments, body) {
      const name = segments[segments.length - 1]!;
      const bytes = checkedBody(body, limits.fileMaxBytes);
      try {
        return await withDir(segments.slice(0, -1), true, "not_found", async (dir) => {
          // Created here (`O_EXCL`), the file gets the group's mode; an existing one keeps its own.
          let created = true;
          const file = await openFile(
            dir,
            name,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
          ).then(
            async (made) => {
              await made.chmod(LOCAL_FILE_MODE);
              return made;
            },
            (err: unknown) => {
              if (errnoOf(err) !== "EEXIST") throw err;
              created = false;
              return openFile(dir, name, fsConstants.O_WRONLY);
            },
          );
          try {
            await file.truncate(0);
            return { ok: true, size: await writeChunks(file, bytes) } as const;
          } catch (err) {
            // A write cut short (the client, the file cap, a full workspace) leaves no partial
            // content: a file it created is removed, one it overwrote is left empty.
            const failure = bodyFailure(err);
            if (failure !== null || failureOfErrno(err, "not_found") === "workspace_full") {
              await (created ? unlink(join(dir, name)) : file.truncate(0)).catch(() => {});
            }
            if (failure !== null) return { ok: false, failure } as const;
            throw err;
          } finally {
            await file.close();
          }
        });
      } finally {
        await bytes.stop();
      }
    },

    list: (segments, recursive, signal) => listTree(tree, segments, recursive, limits, signal),
  };
}

/**
 * List `segments` below `tree`: a directory's entries (and, when `recursive`, theirs), or a file's
 * own entry when `segments` names one. Names and types come from `opendir`, a file's size from
 * `lstat`; nothing is opened but a directory, and that `O_NOFOLLOW`. A symlink, a FIFO, a socket
 * or a device is skipped. Stops, `truncated`, at `listMaxEntries`, at `listMaxBytes`, at
 * `listMaxMillis`, when `signal` aborts, and at a directory the sidecar may not read (one the
 * runner made private); a directory deeper than `maxDepth` is not walked. An entry whose path the
 * gateway would not accept (past `pathMaxBytes` or `segmentMaxBytes`) is left out, the listing
 * `truncated`, and a directory of them not walked.
 */
async function listTree(
  tree: LocalTree,
  segments: readonly string[],
  recursive: boolean,
  limits: Limits,
  signal: AbortSignal | undefined,
): Promise<ListOutcome> {
  const name = segments.at(-1);
  if (name !== undefined) {
    const leaf = await tree.withDir(segments.slice(0, -1), false, "not_found", async (dir) => ({
      ok: true as const,
      info: await lstat(join(dir, name)),
    }));
    if (!leaf.ok) return leaf;
    if (leaf.info.isFile()) {
      return {
        ok: true,
        listing: { entries: [{ path: segments.join("/"), type: "file", size: leaf.info.size }] },
      };
    }
    if (!leaf.info.isDirectory()) return { ok: false, failure: "not_a_directory" };
  }
  const deadline = performance.now() + limits.listMaxMillis;
  return tree.withDir(segments, false, "not_found", async (dir) => {
    const entries: WorkspaceListEntry[] = [];
    const encoder = new TextEncoder();
    let bytes = 0;
    // `stopped`: a bound ended the listing; `truncated`: some entry is missing from it.
    let stopped = false;
    let truncated = false;
    const bounded = () => {
      if (
        stopped ||
        entries.length >= limits.listMaxEntries ||
        performance.now() >= deadline ||
        (signal?.aborted ?? false)
      ) {
        stopped = truncated = true;
      }
      return stopped;
    };
    const walk = async (path: string, relative: string[]): Promise<void> => {
      const handle = await opendir(path, { bufferSize: 128 });
      try {
        for (let dirent = await handle.read(); dirent !== null; dirent = await handle.read()) {
          if (bounded()) return;
          const childRelative = [...relative, dirent.name];
          const childPath = join(path, dirent.name);
          // The entry may be gone, or swapped for something else, since `opendir` named it.
          const info = await lstat(childPath).catch(() => null);
          if (info === null || (!info.isFile() && !info.isDirectory())) continue;
          const entry: WorkspaceListEntry = {
            path: [...segments, ...childRelative].join("/"),
            type: info.isFile() ? "file" : "dir",
            size: info.isFile() ? info.size : 0,
          };
          if (!resolveWorkspacePath(entry.path, { allowRoot: false }, limits).ok) {
            truncated = true;
            continue;
          }
          const size = encoder.encode(JSON.stringify(entry)).byteLength + 1;
          if (bytes + size > limits.listMaxBytes) {
            stopped = truncated = true;
            return;
          }
          bytes += size;
          entries.push(entry);
          if (info.isDirectory() && recursive && childRelative.length < limits.maxDepth) {
            await descend(childPath, childRelative);
          }
        }
      } finally {
        await handle.close().catch(() => {});
      }
    };
    // A subdirectory swapped for a symlink after it was named is not followed: with procfs it is
    // opened `O_NOFOLLOW` and walked through its descriptor, without it `lstat` skips it.
    const descend = async (childPath: string, childRelative: string[]): Promise<void> => {
      try {
        if (tree.procfs) {
          let handle;
          try {
            handle = await open(childPath, O_DIR_NOFOLLOW);
          } catch (err) {
            if (isDenied(err)) truncated = true;
            return;
          }
          try {
            await walk(`/proc/self/fd/${handle.fd}`, childRelative);
          } finally {
            await handle.close();
          }
          return;
        }
        if ((await lstat(childPath)).isDirectory()) await walk(childPath, childRelative);
      } catch (err) {
        // A directory the sidecar may not read leaves the listing incomplete, not failed.
        if (isDenied(err)) truncated = true;
        else if (errnoOf(err) !== "ENOENT") throw err;
      }
    };
    try {
      await walk(dir, []);
    } catch (err) {
      if (errnoOf(err) === "ENOTDIR") return { ok: false, failure: "not_a_directory" } as const;
      throw err;
    }
    return {
      ok: true,
      listing: truncated ? { entries, truncated: true as const } : { entries },
    } as const;
  });
}

function existsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The backend a launch spec's workspace selects, or `null` when the run has none. */
export function workspaceBackendFor(
  workspace: SidecarWorkspace | undefined,
  engine: EngineFetch = dockerEngineFetch(),
): WorkspaceBackend | null {
  if (!workspace) return null;
  return workspace.kind === "docker-archive"
    ? createDockerArchiveBackend(workspace, engine)
    : createLocalBackend(workspace);
}

// ─── Routes ─────────────────────────────────────────────────────────────────

const STATUS: Record<WorkspaceFailure, 400 | 403 | 404 | 409 | 413 | 502 | 507> = {
  not_found: 404,
  not_a_file: 404,
  not_a_directory: 404,
  refused: 403,
  conflict: 409,
  too_large: 413,
  workspace_full: 507,
  incomplete_body: 400,
  backend_error: 502,
};

/**
 * A single `bytes=` range over `size` bytes, `null` when unsatisfiable, `undefined` when absent.
 * Every range of an empty file is unsatisfiable (RFC 9110 §14.1.2).
 */
export function parseRange(header: string | undefined, size: number): ByteRange | null | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, from, to] = match;
  if ((from === "" && to === "") || size === 0) return null;
  if (from === "") {
    const suffix = Number(to);
    if (suffix === 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(from);
  const end = to === "" ? size - 1 : Math.min(Number(to), size - 1);
  if (start >= size || end < start) return null;
  return { start, end };
}

/** `stream`, calling `release` once when it ends, fails or is cancelled. */
function releasingStream(
  stream: ReadableStream<Uint8Array>,
  release: () => void,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            release();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          release();
          controller.error(err);
        }
      },
      cancel(reason) {
        release();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Mount the gateway routes. They sit behind the app's deny-by-default token middleware like every
 * other route. `backend: null` (the run has no workspace) answers `409 no_workspace` on each.
 *
 * At most `transfersMax` file reads and writes are in flight at once (a read until its body is
 * sent or dropped); one more is answered `503 workspace_busy` with `Retry-After: 1` before any of
 * its body is read. Listings have a gate of their own, `listsMax`, answered the same way past it.
 *
 * `PUT /workspace/file` takes a body with a `Content-Length` (checked against the file cap before
 * any byte is read, `413 too_large`) or without one (chunked: its bytes are counted as they
 * arrive, `413 too_large` past the cap); a `Content-Length` that is not a decimal count is a `411`.
 * The body is sent on as it arrives; on `docker-archive` a body without a length is first spooled
 * to the sidecar's own disk, the archive stating its size before its bytes. A write that fails
 * part-way never leaves a partial file:
 *   - a body that ends early or fails (`400 incomplete_body`, also logged: its client is gone),
 *     or one past the cap: on `local`, a file the write created is removed and one it overwrote is
 *     left empty; on `docker-archive`, a body without a length leaves the workspace untouched (it
 *     never reached the engine), one with a length leaves the file empty;
 *   - a full workspace (`507 workspace_full`): the file is left empty (`docker-archive`: the
 *     archive API deletes nothing) or, on `local`, removed when the write created it.
 * A concurrent change to a parent between the existence check and the write can leave a parent the
 * engine created owned by root (`docker-archive`).
 */
export function mountWorkspaceGateway(
  app: Hono,
  backend: WorkspaceBackend | null,
  limits: Limits = WORKSPACE_GATEWAY_LIMITS,
): void {
  /** A failure answer, its body the one `workspaceGatewayFailureSchema` describes. */
  const refusal = (body: WorkspaceGatewayFailure, init: ResponseInit) => Response.json(body, init);
  const noWorkspace = () =>
    refusal({ error: "no_workspace", message: "this run has no workspace" }, { status: 409 });
  const failure = (failure: WorkspaceFailure) =>
    refusal({ error: failure }, { status: STATUS[failure] });
  const badPath = (reason: string) =>
    refusal({ error: "invalid_path", message: reason }, { status: 400 });
  /** A gate of `max` slots: a slot, or `null` when all are taken; its release frees it once. */
  const gate = (max: number) => {
    let inFlight = 0;
    return (): (() => void) | null => {
      if (inFlight >= max) return null;
      inFlight++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight--;
      };
    };
  };
  const acquire = gate(limits.transfersMax);
  const acquireListing = gate(limits.listsMax);
  const busy = (what: string) =>
    refusal(
      { error: "workspace_busy", message: `too many ${what} in flight; retry` },
      { status: 503, headers: { "retry-after": "1" } },
    );

  app.get("/workspace/file", async (c) => {
    if (!backend) return noWorkspace();
    const path = resolveWorkspacePath(c.req.query("path"), { allowRoot: false }, limits);
    if (!path.ok) return badPath(path.reason);
    const release = acquire();
    if (!release) return busy("file transfers");
    let outcome;
    try {
      outcome = await backend.read(path.segments, c.req.raw.signal);
    } catch (err) {
      release();
      throw err;
    }
    if (!outcome.ok) {
      release();
      return failure(outcome.failure);
    }
    const { file } = outcome;
    const range = parseRange(c.req.header("range"), file.size);
    if (range === null) {
      release();
      await file.discard();
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${file.size}` },
      });
    }
    const headers = {
      "content-type": "application/octet-stream",
      "accept-ranges": "bytes",
    };
    if (range === undefined) {
      return new Response(releasingStream(file.stream(), release), {
        status: 200,
        headers: { ...headers, "content-length": String(file.size) },
      });
    }
    return new Response(releasingStream(file.stream(range), release), {
      status: 206,
      headers: {
        ...headers,
        "content-length": String(range.end - range.start + 1),
        "content-range": `bytes ${range.start}-${range.end}/${file.size}`,
      },
    });
  });

  app.put("/workspace/file", async (c) => {
    if (!backend) return noWorkspace();
    const path = resolveWorkspacePath(c.req.query("path"), { allowRoot: false }, limits);
    if (!path.ok) return badPath(path.reason);
    const declared = c.req.header("content-length");
    if (declared !== undefined && !/^\d+$/.test(declared)) {
      return refusal(
        { error: "length_required", message: "a Content-Length is a decimal byte count" },
        { status: 411 },
      );
    }
    const size = declared === undefined ? null : Number(declared);
    if (size !== null && size > limits.fileMaxBytes) return failure("too_large");
    const release = acquire();
    if (!release) return busy("file transfers");
    let outcome;
    try {
      outcome = await backend.write(
        path.segments,
        { size, stream: c.req.raw.body ?? new Blob([]).stream() },
        c.req.raw.signal,
      );
    } finally {
      release();
    }
    if (!outcome.ok) {
      // The client that cut its body is gone: this line is the only trace of the answer.
      if (outcome.failure === "incomplete_body") {
        logger.warn("workspace gateway: write body ended early", { declaredSize: size });
      }
      return failure(outcome.failure);
    }
    return c.json({ size: outcome.size } satisfies WorkspaceWriteResponse);
  });

  app.get("/workspace/list", async (c) => {
    if (!backend) return noWorkspace();
    const path = resolveWorkspacePath(c.req.query("path") ?? "", { allowRoot: true }, limits);
    if (!path.ok) return badPath(path.reason);
    const recursive = c.req.query("recursive");
    if (recursive !== undefined && recursive !== "true" && recursive !== "false") {
      return refusal(
        { error: "invalid_query", message: "recursive must be true or false" },
        { status: 400 },
      );
    }
    const release = acquireListing();
    if (!release) return busy("listings");
    let outcome;
    try {
      outcome = await backend.list(path.segments, recursive === "true", c.req.raw.signal);
    } finally {
      release();
    }
    if (!outcome.ok) return failure(outcome.failure);
    return c.json(outcome.listing satisfies WorkspaceListResponse);
  });
}
