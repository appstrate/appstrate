// SPDX-License-Identifier: Apache-2.0

/** What keeps each file of a draft from leaving, for whom the message is and from where it goes. */

import { describe, expect, it } from "bun:test";
import type { DraftFile, PlaceId } from "../src/composer/drafts.ts";
import { judgeFiles, placeFor, readableAccept, type FilePlace } from "../src/composer/files.ts";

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
  const source = new File(["x".repeat(size)], name, { type });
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

  it("is nowhere when nothing takes it, for want of a place or by its type or its size", () => {
    const untaken = { to: undefined, mark: { kind: "untaken" as const } };
    expect(judged([file("a.pdf", null)], [])).toEqual([untaken]);
    expect(judged([file("a.pdf", null)], [TABLE])).toEqual([untaken]);
    expect(judged([file("a.pdf", null, 11)], [CONTRACT, TABLE])).toEqual([untaken]);
  });
});

describe("what keeps a file in its place", () => {
  it("is read without the media type an extension says already", () => {
    expect(readableAccept("application/pdf, .pdf")).toBe(".pdf");
    expect(readableAccept("image/*,application/pdf")).toBe("image/*, application/pdf");
  });
});
