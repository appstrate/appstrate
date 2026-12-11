// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Where the file arguments of `api_call` and `api_upload` read their bytes:
 * a {@link UploadFileReader}. The reader names a file by the path the model
 * gave and decides alone which paths it serves; the code that consumes it
 * never turns that path into anything else.
 *
 * {@link localFileReader} serves a workspace on this machine's file system
 * (a loop running beside it, `appstrate run`): `resolveSafeFile` confines
 * the path to the workspace and the shared scratch roots, and refuses a
 * symlink.
 */

import { resolveSafeFile } from "../http-call-core.ts";

/** The workspace files a file argument reads. */
export interface UploadFileReader {
  /** The size of a regular file; rejects when the path names no readable file. */
  stat(path: string, signal?: AbortSignal): Promise<{ size: number }>;
  /**
   * The file's bytes, or the `range` of them (`end` inclusive). With
   * `maxBytes`, a file larger than that is refused instead of read.
   */
  read(
    path: string,
    o?: { signal?: AbortSignal; range?: { start: number; end?: number }; maxBytes?: number },
  ): Promise<ReadableStream<Uint8Array>>;
}

/** A {@link UploadFileReader} over a workspace directory of this machine. */
export function localFileReader(workspace: string): UploadFileReader {
  return {
    async stat(path) {
      const { stat } = await resolveSafeFile(workspace, path);
      if (!stat.isFile()) throw new Error(`${JSON.stringify(path)} is not a regular file`);
      return { size: stat.size };
    },
    async read(path, o) {
      const { absPath, stat } = await resolveSafeFile(workspace, path);
      if (!stat.isFile()) throw new Error(`${JSON.stringify(path)} is not a regular file`);
      if (o?.maxBytes !== undefined && stat.size > o.maxBytes) {
        throw new Error(`${JSON.stringify(path)} is over ${o.maxBytes} bytes`);
      }
      const file = Bun.file(absPath);
      const range = o?.range;
      return (
        range ? file.slice(range.start, range.end === undefined ? undefined : range.end + 1) : file
      ).stream();
    },
  };
}

/**
 * Every byte of `stream`, refused past `maxBytes`: the count is checked before
 * each chunk is kept, so an over-long source never sits whole in memory.
 */
export async function readAllBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error(`content is over ${maxBytes} bytes`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
