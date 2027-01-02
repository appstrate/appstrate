// SPDX-License-Identifier: Apache-2.0

/** What keeps each file of a draft from leaving, for whom the message is and from where it goes. */

import { describe, expect, it } from "bun:test";
import { strippedDataUri } from "@appstrate/core/file-uri";
import { UPLOAD_MAX_BYTES } from "@appstrate/core/storage";
import type { DraftFile, PlaceId } from "../src/composer/drafts.ts";
import { judgeFiles, placeFor, type FileMark, type FilePlace } from "../src/composer/files.ts";
import { unknownAt } from "../src/files/uploads.ts";

const MESSAGE: FilePlace = { id: null, limits: { multiple: true, maxSize: 100 } };
const CONTRACT: FilePlace = {
  id: "contract",
  label: "Contrat",
  limits: { accept: "application/pdf,.pdf", maxSize: 10 },
};
const TABLE: FilePlace = { id: "table", label: "Relevé", limits: { accept: ".csv" } };

const HERE = { here: { uri: "upload://1" } };
/** A file of `name`, put in `id` of the agent, and uploaded here. */
const file = (name: string, id?: PlaceId, size = 1) => {
  const place = id && placeFor("agent", id);
  const type = name.endsWith(".pdf") ? "application/pdf" : "text/csv";
  const source = Object.defineProperty(new File([], name, { type }), "size", { value: size });
  return { id: name, source, place, in: HERE } satisfies DraftFile;
};
/** Where each goes for the agent, and its mark. */
const judged = (files: DraftFile[], places?: FilePlace[]) =>
  judgeFiles(files, places, { recipient: "agent", spaceId: "here" }).map(({ to, mark }) => ({
    to,
    mark,
  }));

describe("where a file goes", () => {
  it("is the message once its field is gone, or while none was said", () => {
    expect(judged([file("a.pdf", "gone"), file("b.pdf")], [MESSAGE, CONTRACT])).toEqual([
      { to: null, mark: null },
      { to: null, mark: null },
    ]);
  });

  it("is not said while what takes files is not read", () => {
    const mark = { kind: "unread" } as const;
    expect(judged([file("a.pdf", null), file("b.csv", "contract")])).toEqual(
      Array(2).fill({ to: undefined, mark }),
    );
  });

  it("is nowhere when nothing takes it, for want of a place or by its type, even empty", () => {
    const untaken = { to: undefined, mark: { kind: "untaken" as const } };
    expect(judged([file("a.pdf", null)], [])).toEqual([untaken]);
    expect(judged([file("a.pdf", null)], [TABLE])).toEqual([untaken]);
    expect(judged([file("a.pdf", null, 0)], [TABLE])).toEqual([untaken]);
  });

  it("is nowhere when it is empty, or too large for every field of its type, which it says", () => {
    const ANNEX: FilePlace = { id: "annex", label: "Annexe", limits: { accept: ".pdf" } };
    const markOf = (size: number, places: FilePlace[]) =>
      judged([file("a.pdf", null, size)], places)[0];
    const nowhere = (mark: FileMark) => ({ to: undefined, mark });
    expect(markOf(0, [CONTRACT, ANNEX])).toEqual(nowhere({ kind: "empty" }));
    expect(markOf(UPLOAD_MAX_BYTES + 1, [CONTRACT, ANNEX])).toEqual(
      nowhere({ kind: "size", max: UPLOAD_MAX_BYTES }),
    );
    expect(markOf(11, [CONTRACT, TABLE])).toEqual(nowhere({ kind: "size", max: 10 }));
    expect(markOf(11, [CONTRACT, ANNEX])).toEqual(nowhere({ kind: "unplaced" }));
  });
});

describe("a stored file", () => {
  const PNG = { name: "plan.png", type: "image/png", size: 1 };
  const LARGE = { name: "bail.pdf", type: "application/pdf", size: 101 };
  const RUNS = "appfile://file_1";
  const stored = (uri: string, known: object, id: PlaceId): DraftFile => ({
    id: uri,
    source: { ...unknownAt(uri), ...known },
    place: placeFor("agent", id),
    in: {},
  });
  const TYPE: FileMark = { kind: "type", accept: CONTRACT.limits.accept! };

  it.each<[string, object, FileMark]>([
    ["of another type", PNG, TYPE],
    ["too large", LARGE, { kind: "size", max: 10 }],
    ["known by its address alone", {}, TYPE],
  ])("%s, is refused as an upload, and kept where a run had it", (_, known, mark) => {
    const marks = (...uris: string[]) =>
      judged(
        uris.map((uri) => stored(uri, known, "contract")),
        [CONTRACT],
      ).map((file) => file.mark);
    expect(marks("upload://upl_1")).toEqual([mark]);
    expect(marks(strippedDataUri("image/png", "plan.png"))).toEqual([null]);
    // It takes its room all the same.
    expect(marks(RUNS, RUNS)).toEqual([null, { kind: "count", max: 1 }]);
  });

  it("is judged like any other once it lost the place a run had it in", () => {
    const lost = (known: object) => judged([stored(RUNS, known, null)], [CONTRACT])[0]!.mark;
    expect(lost(PNG)).toEqual({ kind: "untaken" });
    expect(lost({})).toEqual({ kind: "untaken" });
    expect(lost({ ...LARGE, size: 10 })).toEqual({ kind: "unplaced" });
    expect(judged([stored(RUNS, LARGE, "gone")], [MESSAGE])).toEqual([
      { to: null, mark: { kind: "size", max: 100 } },
    ]);
  });
});
