// SPDX-License-Identifier: Apache-2.0

/** The files of `appstrate run --attach`, checked before anything is sent to the platform. */

import { open, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { normalizeMime } from "@appstrate/core/mime";

export interface Attachment {
  /** As it was given, to name the file in a refusal. */
  path: string;
  name: string;
  /** Bytes. */
  size: number;
  /** From the name. */
  mime: string;
  content: Blob;
}

/** Throws on the first path that names no file it can read. */
export async function readAttachments(paths: readonly string[]): Promise<Attachment[]> {
  const attachments: Attachment[] = [];
  for (const path of paths) {
    const absolute = resolve(path);
    const size = await readableSize(absolute).catch((cause: unknown) => {
      throw new Error(`--attach ${path} cannot be read.`, { cause });
    });
    const content = Bun.file(absolute);
    const mime = normalizeMime(content.type);
    attachments.push({ path, name: basename(absolute), size, mime, content });
  }
  return attachments;
}

async function readableSize(path: string): Promise<number> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error("It is not a file.");
  await (await open(path)).close();
  return info.size;
}
