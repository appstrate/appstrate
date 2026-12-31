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
const INVOICES: FilePlace = {
  id: "invoices",
  label: "Factures",
  limits: { accept: ".pdf", multiple: true, maxFiles: 2 },
};
const TABLE: FilePlace = { id: "table", label: "Relevé", limits: { accept: ".csv" } };

const HERE = { here: { uri: "upload://1" } };
/** A file of `name`, put in `id` of the agent: uploaded here, unless `over` says otherwise. */
const file = (name: string, id?: PlaceId, over: Partial<DraftFile> & { size?: number } = {}) => {
  const { size = 1, ...rest } = over;
  const place = id && placeFor("agent", id);
  const type = name.endsWith(".pdf") ? "application/pdf" : "text/csv";
  const source = new File(["x".repeat(size)], name, { type });
  return { id: name, source, place, in: HERE, ...rest } satisfies DraftFile;
};
/** Where each goes for the agent, and its mark. */
const judged = (files: DraftFile[], places?: FilePlace[]) =>
  judgeFiles(files, places, { recipient: "agent", spaceId: "here" }).map(({ to, mark }) => ({
    to,
    mark,
  }));

describe("where a file goes", () => {
  it("is where it was put", () => {
    expect(
      judged([file("a.pdf", null), file("b.pdf", "contract")], [MESSAGE, CONTRACT, TABLE]),
    ).toEqual([
      { to: null, mark: null },
      { to: "contract", mark: null },
    ]);
  });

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

  it("is never a field by itself: its person says which, even of one", () => {
    for (const places of [[CONTRACT], [CONTRACT, INVOICES]])
      expect(judged([file("a.pdf", null), file("b.pdf"), file("c.pdf", "gone")], places)).toEqual(
        Array(3).fill({ to: undefined, mark: { kind: "unplaced" } }),
      );
  });

  it("is not the field of the same name of another recipient", () => {
    const draft = [file("a.pdf", null), file("b.pdf", "contract")];
    const other = (places: FilePlace[]) =>
      judgeFiles(draft, places, { recipient: "other", spaceId: "here" }).map(({ to, mark }) => [
        to,
        mark?.kind,
      ]);
    expect(other([MESSAGE, CONTRACT])).toEqual([
      [null, undefined],
      [null, undefined],
    ]);
    expect(other([CONTRACT])).toEqual([
      [undefined, "unplaced"],
      [undefined, "unplaced"],
    ]);
  });

  it("is nowhere when nothing takes it, for want of a place or by its type or its size", () => {
    const untaken = { to: undefined, mark: { kind: "untaken" as const } };
    expect(judged([file("a.pdf", null)], [])).toEqual([untaken]);
    expect(judged([file("a.pdf", null)], [TABLE])).toEqual([untaken]);
    expect(judged([file("a.pdf", null, { size: 11 })], [CONTRACT, TABLE])).toEqual([untaken]);
  });
});

describe("what keeps a file in its place", () => {
  it("is its type, or its size", () => {
    expect(
      judged(
        [
          file("a.csv", "contract"),
          file("b.pdf", "contract", { size: 11 }),
          file("c.pdf", null, { size: 101 }),
        ],
        [MESSAGE, CONTRACT],
      ),
    ).toEqual([
      { to: "contract", mark: { kind: "type", accept: "application/pdf,.pdf" } },
      { to: "contract", mark: { kind: "size", max: 10 } },
      { to: null, mark: { kind: "size", max: 100 } },
    ]);
  });

  it("is read without the media type an extension says already", () => {
    expect(readableAccept("application/pdf, .pdf")).toBe(".pdf");
    expect(readableAccept("image/*,application/pdf")).toBe("image/*, application/pdf");
  });

  it("is their number, the first ones staying: one that is refused takes no one's place", () => {
    const marks = (files: DraftFile[], place: FilePlace) =>
      judged(files, [place]).map(({ mark }) => mark?.kind ?? null);
    expect(marks([file("a.pdf", "contract"), file("b.pdf", "contract")], CONTRACT)).toEqual([
      null,
      "count",
    ]);
    const invoices = ["a.csv", "b.pdf", "c.pdf", "d.pdf"].map((name) => file(name, "invoices"));
    expect(marks(invoices, INVOICES)).toEqual(["type", null, null, "count"]);
    expect(judged(invoices, [INVOICES])[3]!.mark).toEqual({ kind: "count", max: 2 });
    // The message has no such limit of its own.
    expect(
      marks(
        ["a.pdf", "b.pdf", "c.pdf"].map((name) => file(name, null)),
        MESSAGE,
      ),
    ).toEqual([null, null, null]);
  });

  it("is the space it is not in, or that it is on its way to", () => {
    const source = { uri: "appstrate://files/1", name: "s.pdf", type: "application/pdf", size: 1 };
    const files = [
      file("there.pdf", null, { in: { there: { uri: "upload://1" } } }),
      file("going.pdf", null, { in: { here: "going", there: { uri: "upload://1" } } }),
      file("failed.pdf", null, { in: { here: { refused: "storage_limit_exceeded" } } }),
      // Kept by the platform: it goes as it is.
      { ...file("stored.pdf", null, { in: {} }), source },
    ];
    const marks = (spaceId?: string) =>
      judgeFiles(files, [MESSAGE], { recipient: "agent", spaceId }).map(({ mark }) => mark);
    expect(marks("here")).toEqual([
      { kind: "elsewhere" },
      { kind: "uploading" },
      { kind: "failed", code: "storage_limit_exceeded" },
      null,
    ]);
    expect(marks("there")).toEqual([null, null, { kind: "elsewhere" }, null]);
    expect(marks(undefined)).toEqual([
      { kind: "elsewhere" },
      { kind: "elsewhere" },
      { kind: "elsewhere" },
      null,
    ]);
  });

  it("is the place before the space: one that does not go is not asked in", () => {
    const elsewhere = { in: {} };
    expect(
      judged(
        [file("a.csv", "contract", elsewhere), file("b.pdf", "contract", elsewhere)],
        [CONTRACT],
      ).map(({ mark }) => mark?.kind),
    ).toEqual(["type", "elsewhere"]);
    expect(judged([file("a.pdf", null, elsewhere)], [])[0]!.mark?.kind).toBe("untaken");
  });

  it("is judged again on the same draft, which says nothing of it", () => {
    const draft = [file("a.pdf", "contract"), file("b.pdf", null)].map((each) =>
      Object.freeze(each),
    );
    const first = judged(draft, [MESSAGE, CONTRACT]);
    expect(judged(draft, []).map(({ mark }) => mark?.kind)).toEqual(["untaken", "untaken"]);
    expect(judged(draft, [MESSAGE, CONTRACT])).toEqual(first);
  });
});
