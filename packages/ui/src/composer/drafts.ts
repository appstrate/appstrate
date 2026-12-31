// SPDX-License-Identifier: Apache-2.0

/** The messages a page is writing, whichever box shows them: their text, their files, one state. */

import type { Uploads } from "./uploads.ts";

/** What a message puts files in: a field by its id, or itself (`null`: a field may have any name). */
export type PlaceId = string | null;

/** A file the platform keeps: it goes as it is. */
export interface StoredFile {
  uri: string;
  name: string;
  type: string;
  /** Bytes; 0 while it is not known. */
  size: number;
}

export interface DraftFile {
  id: string;
  source: File | StoredFile;
  /** Absent: not said yet. */
  place?: PlaceId;
  /** Where it stands in each space it was added to; `refused`: a code. */
  in: Readonly<Record<string, "going" | { uri: string } | { refused: string }>>;
}

export interface Draft {
  text: string;
  files: readonly DraftFile[];
  /** What it was written after, an opaque id; `null` before anything. */
  after: string | null;
}

/** A write is read at once. A draft with no text and no file is over. */
export interface Drafts {
  /** The same object until that draft changes. */
  get: (key: string) => Draft;
  subscribe: (listener: () => void) => () => void;
  /** `after` dates a draft that begins. */
  write: (key: string, text: string, after: string | null) => void;
  /** Puts a file in the draft, in no space yet; answers its id. */
  add: (key: string, file: File, at: { place?: PlaceId; after: string | null }) => string;
  place: (key: string, fileId: string, place: PlaceId) => void;
  remove: (key: string, fileId: string) => void;
  /** Uploads there those that are not, nor on their way. */
  addTo: (key: string, spaceId: string, fileIds: readonly string[]) => void;
  /** Below what is written. A file this page uploaded is that one again, in the space it is in. */
  put: (key: string, given: { text: string; files?: readonly StoredFile[] }) => void;
  /** Puts in `to` all that `from` holds, uploads under way included; `from` is over. */
  move: (from: string, to: string) => void;
  /** Dates again what is written: its person chose to go on from there. */
  follow: (key: string, after: string | null) => void;
  end: (key: string) => void;
  clear: () => void;
}

const NOTHING: Draft = { text: "", files: [], after: null };

/** Puts in `to` all that `from` holds, above what is written there. */
export function moveAbove(drafts: Drafts, from: string, to: string) {
  drafts.move(to, from);
  drafts.move(from, to);
}

const isBlank = (text: string) => text.trim() === "";

/** Whether it holds something: a blank is no message yet. */
export const isWritten = ({ text, files }: Pick<Draft, "text" | "files">) =>
  !isBlank(text) || files.length > 0;

const below = (above: string, text: string) => {
  if (isBlank(above)) return text;
  return isBlank(text) ? above : `${above}\n\n${text}`;
};

/** The code of a refusal; what never answered has none. */
const codeOf = (error: unknown) => {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" ? code : "failed";
};

export function createDrafts({ stage, fileOf }: Pick<Uploads, "stage" | "fileOf">): Drafts {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  /** Stops the uploads of a file, by its id. */
  const stops = new Map<string, AbortController>();
  let made = 0;

  const get = (key: string) => drafts.get(key) ?? NOTHING;
  const tell = () => {
    for (const listener of [...listeners]) listener();
  };
  const set = (key: string, draft: Draft) => {
    if (draft.text === "" && draft.files.length === 0) drafts.delete(key);
    else drafts.set(key, draft);
    tell();
  };
  /** The date of `draft` once more is written in it. */
  const dated = (draft: Draft, now: string | null) => (isWritten(draft) ? draft.after : now);
  const change = (key: string, fileIds: readonly string[], to: (file: DraftFile) => DraftFile) => {
    const draft = get(key);
    const files = draft.files.map((file) => (fileIds.includes(file.id) ? to(file) : file));
    set(key, { ...draft, files });
  };
  const stop = ({ id }: DraftFile) => {
    stops.get(id)?.abort();
    stops.delete(id);
  };

  const addTo: Drafts["addTo"] = (key, spaceId, fileIds) => {
    const standing = (stay: DraftFile["in"][string]) => (file: DraftFile) => ({
      ...file,
      in: { ...file.in, [spaceId]: stay },
    });
    const leaving = get(key).files.flatMap(({ id, source, in: { [spaceId]: stay } }) =>
      "uri" in source || !fileIds.includes(id) || stay === "going" || (stay && "uri" in stay)
        ? []
        : [{ id, source }],
    );
    if (leaving.length === 0) return;
    change(
      key,
      leaving.map(({ id }) => id),
      standing("going"),
    );
    for (const { id, source } of leaving) {
      // The draft that holds it by then.
      const settle = (stay: DraftFile["in"][string]) => {
        const held = [...drafts].find(([, { files }]) => files.some((file) => file.id === id));
        if (held) change(held[0], [id], standing(stay));
      };
      const stopped = stops.get(id) ?? new AbortController();
      stops.set(id, stopped);
      stage(source, spaceId, stopped.signal).then(
        (uri) => settle({ uri }),
        (error: unknown) => settle({ refused: codeOf(error) }),
      );
    }
  };

  return {
    get,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    write: (key, text, after) => {
      const draft = get(key);
      if (draft.text !== text) set(key, { ...draft, text, after: dated(draft, after) });
    },
    add: (key, source, { place, after }) => {
      const draft = get(key);
      const file: DraftFile = { id: String(++made), source, place, in: {} };
      set(key, { ...draft, files: [...draft.files, file], after: dated(draft, after) });
      return file.id;
    },
    place: (key, fileId, place) => change(key, [fileId], (file) => ({ ...file, place })),
    remove: (key, fileId) => {
      const draft = get(key);
      draft.files.filter(({ id }) => id === fileId).forEach(stop);
      set(key, { ...draft, files: draft.files.filter(({ id }) => id !== fileId) });
    },
    addTo,
    put: (key, { text, files = [] }) => {
      const draft = get(key);
      const added = files.map((given): DraftFile => {
        const own = fileOf(given.uri);
        const held =
          own?.spaceId === undefined
            ? { source: given, in: {} }
            : { source: own.file, in: { [own.spaceId]: { uri: given.uri } } };
        return { id: String(++made), place: null, ...held };
      });
      set(key, { ...draft, text: below(draft.text, text), files: [...draft.files, ...added] });
    },
    move: (from, to) => {
      const moved = drafts.get(from);
      if (!moved || from === to) return;
      const draft = get(to);
      drafts.delete(from);
      set(to, {
        text: below(draft.text, moved.text),
        files: [...draft.files, ...moved.files],
        after: dated(draft, moved.after),
      });
    },
    follow: (key, after) => set(key, { ...get(key), after }),
    end: (key) => {
      get(key).files.forEach(stop);
      set(key, NOTHING);
    },
    clear: () => {
      for (const { files } of drafts.values()) files.forEach(stop);
      drafts.clear();
      tell();
    },
  };
}
