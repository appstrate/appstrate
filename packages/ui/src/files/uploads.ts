// SPDX-License-Identifier: Apache-2.0

/** The files a page uploads. An address serves for a while; the page keeps the file it was made of. */

import { isAttachmentUri, strippedDataUriName } from "@appstrate/core/file-uri";

/** A file the platform keeps: it goes as it is. */
export interface StoredFile {
  uri: string;
  name: string;
  /** Empty while it is not known. */
  type: string;
  /** Bytes; 0 while it is not known. */
  size: number;
}

/**
 * The addresses in the value of a file field, one or a list: what a run keeps of a file sent inside its
 * input is one, though it opens nothing.
 */
export const addressesIn = (value: unknown): string[] =>
  [value]
    .flat()
    .filter((each) => typeof each === "string")
    .filter((each) => isAttachmentUri(each) || strippedDataUriName(each) !== null);

/** A file of which its address alone is known. */
export const unknownAt = (uri: string): StoredFile => ({
  uri,
  name: strippedDataUriName(uri) ?? uri.slice(uri.indexOf("://") + 3),
  type: "",
  size: 0,
});

/** Rejects once `signal` aborts. `spaceId` absent: the space the page's address names. */
export type Upload = (
  file: File,
  spaceId: string | undefined,
  signal?: AbortSignal,
) => Promise<string>;

export interface Uploads {
  stage: Upload;
  /**
   * An address that serves now: the same, or that of a second upload of the same file in the same
   * space once its time is over. One this page did not make comes back as it is.
   */
  live: (uri: string) => Promise<string>;
  /** The file this page made an address of, and the space it is in. */
  fileOf: (uri: string) => { file: File; spaceId: string | undefined } | undefined;
  /** Forgets them all, and stops what is under way. */
  clear: () => void;
}

/** What refused an upload. Only the platform's own refusals have a `code`. */
export interface UploadRefusal {
  kind: "failed";
  code?: string;
  /** In the server's words, which a sentence of the app may quote. */
  message: string;
}

/** How an upload ended: its address, or what refused it. */
export type UploadOutcome = { uri: string } | { refusal: UploadRefusal };

/** Never rejects. */
export const outcomeOf = (upload: Promise<string>): Promise<UploadOutcome> =>
  upload.then(
    (uri) => ({ uri }),
    (error: unknown) => {
      const { code, message = "" } = (error ?? {}) as { code?: unknown; message?: string };
      // That of a stopped one is a number.
      return { refusal: { kind: "failed", message, ...(typeof code === "string" && { code }) } };
    },
  );

/** `value`, plain JSON to send, with addresses that serve now: it may leave long after its uploads. */
export async function renewed<T>(value: T, live: Uploads["live"]): Promise<T> {
  if (typeof value === "string") return (await live(value)) as T;
  if (Array.isArray(value)) {
    return (await Promise.all(value.map((each) => renewed(each, live)))) as T;
  }
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).map(async ([key, each]) => [
    key,
    await renewed(each, live),
  ]);
  return Object.fromEntries(await Promise.all(entries)) as T;
}

interface Staged {
  file: File;
  spaceId: string | undefined;
  /** By the page's own clock, before the server's time began: a skewed clock changes nothing. */
  since: number;
  /** What takes its place, one for all who ask. */
  next?: Promise<string>;
}

/** What a request takes to reach the server with an address that still serves. */
const MARGIN_MS = 60_000;

export function createUploads({ upload, lifeMs }: { upload: Upload; lifeMs: number }): Uploads {
  const staged = new Map<string, Staged>();
  let ending = new AbortController();

  const stage: Upload = async (file, spaceId, signal) => {
    const since = Date.now();
    const ended = ending.signal;
    const uri = await upload(file, spaceId, signal ? AbortSignal.any([signal, ended]) : ended);
    staged.set(uri, { file, spaceId, since });
    return uri;
  };

  /** Judged at `asked`, never as an upload lands: one that takes longer than it serves is not made again. */
  const liveAt = async (asked: number, uri: string): Promise<string> => {
    const made = staged.get(uri);
    if (!made || asked - made.since < lifeMs - MARGIN_MS) return uri;
    made.next ??= stage(made.file, made.spaceId).catch((error: unknown) => {
      made.next = undefined;
      throw error;
    });
    return liveAt(asked, await made.next);
  };

  return {
    stage,
    live: (uri) => liveAt(Date.now(), uri),
    fileOf: (uri) => staged.get(uri),
    clear: () => {
      ending.abort();
      ending = new AbortController();
      staged.clear();
    },
  };
}
