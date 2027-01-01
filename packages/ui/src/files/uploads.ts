// SPDX-License-Identifier: Apache-2.0

/** The files a page uploads. An address serves for a while; the page keeps the file it was made of. */

/** A file the platform keeps: it goes as it is. */
export interface StoredFile {
  uri: string;
  name: string;
  type: string;
  /** Bytes; 0 while it is not known. */
  size: number;
}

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

/** How an upload ended: its address, or the code of what refused it. */
export type UploadOutcome = { uri: string } | { refused: string };

/** Never rejects. What never answered has no code of its own. */
export const outcomeOf = (upload: Promise<string>): Promise<UploadOutcome> =>
  upload.then(
    (uri) => ({ uri }),
    (error: unknown) => {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      return { refused: typeof code === "string" ? code : "failed" };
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
