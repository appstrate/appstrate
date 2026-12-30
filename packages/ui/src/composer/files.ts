// SPDX-License-Identifier: Apache-2.0

/**
 * Where each file of a draft goes, and what keeps it there. Computed from what the message may hold
 * and from its space, never stored: for another recipient the same draft is judged again.
 */

import { fileRefusal, type FileFieldLimits } from "@appstrate/core/form";
import { extensionForMime } from "@appstrate/core/naming";
import type { DraftFile, PlaceId } from "./drafts.ts";

/** What takes files: the message itself, or a field by the name its person reads. */
export type FilePlace =
  | { id: null; limits: FileFieldLimits }
  | { id: string; label: string; limits: FileFieldLimits; required?: boolean };

/** Why a file keeps the message from leaving. */
export type FileMark =
  /** A field could take it: its person says which. */
  | { kind: "unplaced" }
  /** Nothing here takes it. */
  | { kind: "untaken" }
  | { kind: "type"; accept: string }
  | { kind: "size" | "count"; max: number }
  /** It was not added to this space. */
  | { kind: "elsewhere" }
  | { kind: "uploading" }
  | { kind: "failed"; code: string };

/** Either what keeps it, or its address. */
type Verdict = { mark: FileMark } | { mark: null; uri: string };

/** `to`: where it goes; absent, nowhere. */
export type JudgedFile = DraftFile & { to?: PlaceId } & Verdict;

/** A field is one recipient's: another's of the same name is another place. */
export const placeFor = (recipient: string, id: PlaceId): PlaceId =>
  id === null ? null : `${recipient} ${id}`;

/** Whether a place takes a file, by its type and its size. */
export const takesFile = ({ limits }: FilePlace, { source }: Pick<DraftFile, "source">) =>
  fileRefusal(source, limits) === undefined;

/** An `accept` as a person reads it: a media type whose own extension is there too says nothing more. */
export function readableAccept(accept: string): string {
  const formats = accept.split(",").map((each) => each.trim());
  return formats
    .filter((each) => each.endsWith("/*") || !formats.includes(`.${extensionForMime(each)}`))
    .join(", ");
}

function verdictIn(spaceId: string | undefined, { source, in: stays }: DraftFile): Verdict {
  if ("uri" in source) return { mark: null, uri: source.uri };
  const stay = spaceId === undefined ? undefined : stays[spaceId];
  if (!stay) return { mark: { kind: "elsewhere" } };
  if (stay === "going") return { mark: { kind: "uploading" } };
  return "uri" in stay
    ? { mark: null, uri: stay.uri }
    : { mark: { kind: "failed", code: stay.refused } };
}

/** `spaceId` absent: there is none to upload in. */
export function judgeFiles(
  files: readonly DraftFile[],
  places: readonly FilePlace[],
  { recipient, spaceId }: { recipient: string; spaceId: string | undefined },
): JudgedFile[] {
  /** How many each place took so far. */
  const taken = new Map<PlaceId, number>();
  return files.map((file) => {
    const place =
      places.find(({ id }) => placeFor(recipient, id) === file.place) ??
      places.find(({ id }) => id === null);
    if (!place) {
      const kind = places.some((each) => takesFile(each, file)) ? "unplaced" : "untaken";
      return { ...file, mark: { kind } };
    }
    const { accept, maxSize, multiple, maxFiles } = place.limits;
    const inPlace = { ...file, to: place.id };
    const refusal = fileRefusal(file.source, place.limits);
    if (refusal === "type") return { ...inPlace, mark: { kind: "type", accept: accept! } };
    if (refusal === "size") return { ...inPlace, mark: { kind: "size", max: maxSize! } };
    const max = multiple ? maxFiles : 1;
    const count = (taken.get(place.id) ?? 0) + 1;
    taken.set(place.id, count);
    if (max !== undefined && count > max) return { ...inPlace, mark: { kind: "count", max } };
    return { ...inPlace, ...verdictIn(spaceId, file) };
  });
}
