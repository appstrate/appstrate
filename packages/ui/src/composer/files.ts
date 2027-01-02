// SPDX-License-Identifier: Apache-2.0

/**
 * Where each file of a draft goes, and what keeps it there. Computed from what the message may hold
 * and from its space, never stored: for another recipient the same draft is judged again.
 */

import { isUploadUri } from "@appstrate/core/file-uri";
import type { FileFieldLimits } from "@appstrate/core/form";
import { boundsOf, judgeOf, type FileRefusal } from "../files/refusals.ts";
import type { DraftFile, PlaceId } from "./drafts.ts";

/** What takes files: the message itself, or a field by the name its person reads. */
export type FilePlace = {
  limits: FileFieldLimits;
  /** What its person is told of it, under its name. */
  description?: string;
} & (
  | { id: null }
  | {
      id: string;
      label: string;
      required?: boolean;
      /** The settings of the recipient give it a file, which one given here replaces. */
      inSettings?: boolean;
    }
);

/** Why a file keeps the message from leaving. */
export type FileMark =
  | FileRefusal
  /** A field could take it: its person says which. */
  | { kind: "unplaced" }
  /** No field is for its type. */
  | { kind: "untaken" }
  /** It was not added to this space. */
  | { kind: "elsewhere" }
  | { kind: "uploading" }
  | { kind: "unread" };

/** Either what keeps it, or its address. */
type Verdict = { mark: FileMark } | { mark: null; uri: string };

/** `to`: where it goes; absent, nowhere. */
export type JudgedFile = DraftFile & { to?: PlaceId } & Verdict;

/** A field is one recipient's: another's of the same name is another place. */
export const placeFor = (recipient: string, id: PlaceId): PlaceId =>
  id === null ? null : `${recipient} ${id}`;

export const takesFile = ({ limits }: FilePlace, { source }: Pick<DraftFile, "source">) =>
  judgeOf(limits)(source) === undefined;

function verdictIn(spaceId: string | undefined, { source, in: stays }: DraftFile): Verdict {
  if ("uri" in source) return { mark: null, uri: source.uri };
  const stay = spaceId === undefined ? undefined : stays[spaceId];
  if (!stay) return { mark: { kind: "elsewhere" } };
  if (stay === "going") return { mark: { kind: "uploading" } };
  return "uri" in stay ? { mark: null, uri: stay.uri } : { mark: stay.refusal };
}

/** `places` absent: not read yet. `spaceId` absent: there is none to upload in. */
export function judgeFiles(
  files: readonly DraftFile[],
  places: readonly FilePlace[] | undefined,
  { recipient, spaceId }: { recipient: string; spaceId: string | undefined },
): JudgedFile[] {
  const judges = new Map(places?.map(({ id, limits }) => [id, judgeOf(limits)]));
  return files.map((file) => {
    if (!places) return { ...file, mark: { kind: "unread" } };
    const { source } = file;
    const own = places.find(({ id }) => placeFor(recipient, id) === file.place);
    const place = own ?? places.find(({ id }) => id === null);
    if (!place) {
      const ofItsType = places.filter(({ limits }) => judgeOf(limits)(source)?.kind !== "type");
      if (ofItsType.length === 0) return { ...file, mark: { kind: "untaken" } };
      // The one that takes the largest files answers for them all.
      const maxSize = Math.max(...ofItsType.map(({ limits }) => boundsOf(limits).size));
      return { ...file, mark: judgeOf({ maxSize })(source) ?? { kind: "unplaced" } };
    }
    // What a run was given is not judged again where it had it: it can run again as it was. An
    // upload is: its draft can change recipient.
    const kept = own !== undefined && "uri" in source && !isUploadUri(source.uri);
    const refusal = judges.get(place.id)!(source, kept);
    return { ...file, to: place.id, ...(refusal ? { mark: refusal } : verdictIn(spaceId, file)) };
  });
}
