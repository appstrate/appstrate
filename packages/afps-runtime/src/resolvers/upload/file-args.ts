// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The file arguments of an `{ns}__api_call`, resolved by the side that holds
 * the workspace before the call goes to the side that holds the credential:
 *
 * - `body: { fromFile }` becomes the canonical `{ fromBytes, encoding: "base64" }`,
 *   and so does each `fromFile` part of a `{ multipart }` body, so the model
 *   authors a tiny argument and the bytes never enter its context;
 * - `responseMode: { toFile }` is taken off the arguments and handed back, for
 *   the result's shaping to write the response body there.
 *
 * The credential side has no workspace: it never sees an agent file or path.
 * It decodes the bytes once, injects the credential and calls upstream. The
 * bytes cross that boundary as base64 inside one envelope, so a body file is
 * capped at `MAX_REQUEST_BODY_SIZE` (default 10 MB; base64 ≈ 13.3 MB, within
 * the 16 MB MCP envelope). Larger payloads belong on `{ns}__api_upload`.
 */

import { getErrorMessage } from "@appstrate/core/errors";
import { MAX_REQUEST_BODY_SIZE } from "../http-call-core.ts";
import { readAllBounded, type UploadFileReader } from "./files.ts";

/**
 * Thrown when a `fromFile` reference cannot be read (missing file, symlink,
 * outside the workspace) or exceeds the request-body cap: a tool-level error
 * the model can act on, not a run failure.
 */
export class ApiCallBodyResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiCallBodyResolveError";
  }
}

interface ResolveApiCallBodyOptions {
  /** Where `fromFile` paths are read. */
  files: UploadFileReader;
  /** Max raw (pre-base64) bytes. Defaults to {@link MAX_REQUEST_BODY_SIZE}. */
  maxBytes?: number;
  signal?: AbortSignal;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KB`;
  return `${bytes} bytes`;
}

/** Read one workspace file into memory, refused past `maxBytes`. */
async function readBodyFile(
  path: string,
  maxBytes: number,
  opts: ResolveApiCallBodyOptions,
  what: string,
): Promise<Uint8Array> {
  const cannotRead = (err: unknown) =>
    new ApiCallBodyResolveError(
      `api_call: cannot read ${what} ${JSON.stringify(path)}: ${getErrorMessage(err)}`,
    );
  let size: number;
  try {
    ({ size } = await opts.files.stat(path, opts.signal));
  } catch (err) {
    throw cannotRead(err);
  }
  if (size > maxBytes) {
    throw new ApiCallBodyResolveError(
      `api_call: ${what} ${JSON.stringify(path)} is ${size} bytes, over the ${formatBytes(maxBytes)} ` +
        `request-body cap for workspace files on the platform runtime — the bytes cross the ` +
        `boundary to the credential proxy as base64, so there is no streaming. Use {ns}__api_upload ` +
        `(resumable) or a dedicated integration for larger payloads.`,
    );
  }
  try {
    const stream = await opts.files.read(path, { maxBytes, signal: opts.signal });
    return await readAllBounded(stream, maxBytes, opts.signal);
  } catch (err) {
    opts.signal?.throwIfAborted();
    throw cannotRead(err);
  }
}

const toBase64 = (data: Uint8Array) => Buffer.from(data).toString("base64");

/**
 * Resolve the workspace files of a body: `{ fromFile }` becomes
 * `{ fromBytes, encoding: "base64" }`, and so does each `fromFile` part of a
 * `{ multipart }` body (its `filename` defaulting to the file's basename), the
 * parts' files sharing one cap. Every other body shape passes through.
 */
export async function resolveApiCallBody(
  body: unknown,
  opts: ResolveApiCallBodyOptions,
): Promise<unknown> {
  if (body == null || typeof body !== "object") return body;
  const maxBytes = opts.maxBytes ?? MAX_REQUEST_BODY_SIZE;
  const fromFile = (body as Record<string, unknown>).fromFile;
  if (typeof fromFile === "string") {
    const data = await readBodyFile(fromFile, maxBytes, opts, "body file");
    return { fromBytes: toBase64(data), encoding: "base64" };
  }
  const parts = (body as Record<string, unknown>).multipart;
  if (!Array.isArray(parts)) return body;
  let remaining = maxBytes;
  const resolved: unknown[] = [];
  for (const part of parts) {
    const path = (part as Record<string, unknown> | null)?.fromFile;
    if (typeof path !== "string") {
      resolved.push(part);
      continue;
    }
    const data = await readBodyFile(path, remaining, opts, "multipart file");
    remaining -= data.byteLength;
    const { fromFile: _path, filename, ...rest } = part as Record<string, unknown>;
    resolved.push({
      ...rest,
      fromBytes: toBase64(data),
      encoding: "base64",
      filename: typeof filename === "string" ? filename : (path.split("/").pop() ?? path),
    });
  }
  return { ...(body as Record<string, unknown>), multipart: resolved };
}

/** An `api_call`'s arguments with their file references resolved, or the error that ends the call. */
export type ApiCallFileArgs =
  | {
      /** The arguments to send: body resolved, `responseMode` removed. */
      args: Record<string, unknown>;
      /** `responseMode.toFile`, when the call asked for its body in a file. */
      responseToFile?: string;
    }
  | { error: string };

/**
 * Resolve the file arguments of one `api_call`: `responseMode` is removed (the
 * credential side has no workspace to write to) and its `toFile` returned, and
 * a `{ fromFile }` body is read through `files`. A body that cannot be read is
 * the call's `error`, for the model to act on.
 */
export async function resolveApiCallFileArgs(
  params: Record<string, unknown>,
  files: UploadFileReader,
  signal?: AbortSignal,
): Promise<ApiCallFileArgs> {
  let args = params;
  let responseToFile: string | undefined;
  if (args.responseMode !== undefined) {
    const rm = args.responseMode as { toFile?: unknown } | null;
    if (rm && typeof rm.toFile === "string") responseToFile = rm.toFile;
    const { responseMode: _responseMode, ...rest } = args;
    args = rest;
  }
  if (args.body !== undefined) {
    try {
      args = { ...args, body: await resolveApiCallBody(args.body, { files, signal }) };
    } catch (err) {
      if (err instanceof ApiCallBodyResolveError) return { error: err.message };
      throw err;
    }
  }
  return { args, ...(responseToFile !== undefined ? { responseToFile } : {}) };
}
