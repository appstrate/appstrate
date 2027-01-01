// SPDX-License-Identifier: Apache-2.0

/** Which files a place takes, and how a refusal is said. */

import { describe, expect, it } from "bun:test";
import { UPLOAD_MAX_BYTES } from "@appstrate/core/storage";
import { judgeOf, refusalText, type FileRefusal } from "../src/files/refusals.ts";
import type { Words } from "../src/words.ts";

const file = (name: string, type = "", size = 1) => ({ name, type, size });
const PDF = "application/pdf";
const EXE = "application/x-msdownload";

describe("the type of a file", () => {
  it.each([
    ["*/*", "img.png", "image/png"],
    ["*/*", "noext", ""],
    // By its extension, whatever the case and the type a browser gives it.
    [".pdf", "report.pdf", PDF],
    [".pdf", "REPORT.PDF", ""],
    [".PDF", "report.pdf", PDF],
    ["image/*", "a.png", "image/png"],
    ["image/*", "a.jpg", "image/jpeg"],
    [PDF, "a.pdf", PDF],
    [PDF, "noext", "Application/PDF"],
    // Any of a list.
    [`.docx, ${PDF}`, "a.pdf", PDF],
    [".pdf, image/*", "a.png", "image/png"],
    [".pdf, */*", "a.exe", EXE],
    [" , .pdf , ", "a.pdf", PDF],
    // Nothing said.
    [" , ", "a.exe", EXE],
    ["", "a.exe", EXE],
    [undefined, "a.exe", EXE],
  ])("is taken by %p: %s, %p", (accept, name, type) => {
    expect(judgeOf({ accept })(file(name, type))).toBeUndefined();
  });

  it.each([
    [".pdf", "report.docx", "application/vnd.openxmlformats"],
    [".pdf", "noext", PDF],
    [".pdf", "pdf", ""],
    ["image/*", "a.pdf", PDF],
    [PDF, "a.json", "application/json"],
    [".pdf, image/*", "a.exe", EXE],
  ])("is refused by %p: %s, %p", (accept, name, type) => {
    expect(judgeOf({ accept })(file(name, type))).toEqual({ kind: "type", accept });
  });
});

describe("the size of a file", () => {
  it("is taken up to what its place declares, and judged after its type", () => {
    const judge = judgeOf({ accept: ".pdf", maxSize: 100, multiple: true });
    expect(judge(file("a.pdf", PDF, 100))).toBeUndefined();
    expect(judge(file("a.pdf", PDF, 101))).toEqual({ kind: "size", max: 100 });
    expect(judge(file("a.txt", "", 101))).toEqual({ kind: "type", accept: ".pdf" });
  });

  it("is refused at 0, which a stored one also says while its size is not known", () => {
    expect(judgeOf({})(new File([], "a.pdf"))).toEqual({ kind: "empty" });
    expect(judgeOf({})(file("a.pdf", PDF, 0))).toBeUndefined();
  });

  it.each([[undefined], [0], [2 * UPLOAD_MAX_BYTES]])(
    "is never above what the platform takes, when its place declares %p",
    (maxSize) => {
      const judge = judgeOf({ maxSize, multiple: true });
      expect(judge(file("a", "", UPLOAD_MAX_BYTES))).toBeUndefined();
      expect(judge(file("a", "", UPLOAD_MAX_BYTES + 1))).toEqual({
        kind: "size",
        max: UPLOAD_MAX_BYTES,
      });
    },
  );
});

describe("the number of files", () => {
  /** How many of five files are taken, and what is said of the next one. */
  const taken = (...given: Parameters<typeof judgeOf>) => {
    const judge = judgeOf(...given);
    const said = Array.from({ length: 5 }, () => judge(file("a")));
    return [said.filter((refusal) => !refusal).length, said.find((refusal) => refusal)];
  };

  it("is one, as many as a list declares, or any, with those that are there already", () => {
    expect(taken({})).toEqual([1, { kind: "count", max: 1 }]);
    expect(taken({}, 1)).toEqual([0, { kind: "count", max: 1 }]);
    expect(taken({ multiple: true, maxFiles: 3 })).toEqual([3, { kind: "count", max: 3 }]);
    expect(taken({ multiple: true, maxFiles: 3 }, 2)).toEqual([1, { kind: "count", max: 3 }]);
    expect(taken({ multiple: true }, 100)).toEqual([5, undefined]);
  });

  it("leaves out those of another type, too large or empty", () => {
    const judge = judgeOf({ accept: ".pdf", maxSize: 10 });
    judge(file("a.txt"));
    judge(file("a.pdf", PDF, 11));
    judge(new File([], "a.pdf"));
    expect(judge(file("a.pdf", PDF))).toBeUndefined();
    expect(judge(file("b.pdf", PDF))).toEqual({ kind: "count", max: 1 });
  });
});

it.each<[FileRefusal, string]>([
  [{ kind: "type", accept: "image/*,.csv" }, "settings:file.formats image/*, .csv"],
  [{ kind: "type", accept: "text/*, .txt" }, "settings:file.formats text/*, .txt"],
  // A media type whose own extension is there says nothing more.
  [{ kind: "type", accept: "application/pdf, .pdf" }, "settings:file.formats .pdf"],
  [{ kind: "type", accept: "image/*,application/pdf" }, "settings:file.formats image/*, " + PDF],
  [{ kind: "size", max: 2048 }, "settings:file.tooLarge 2,0 Ko"],
  [{ kind: "empty" }, "settings:file.empty"],
  [{ kind: "count", max: 2 }, "settings:file.maxFiles 2"],
  // In the app's own sentence, which may quote the server's words.
  [{ kind: "failed", code: "unauthorized", message: "no" }, "common:apiError.unauthorized no"],
  [{ kind: "failed", code: "storage_limit_exceeded", message: "no" }, "settings:file.storageLimit"],
  // One the app has no sentence for, and what never answered.
  [{ kind: "failed", code: "unheard_of", message: "no" }, "settings:file.failed"],
  [{ kind: "failed", message: "Failed to fetch" }, "settings:file.failed"],
])("says of %j: %s", (refusal, text) => {
  const t: Words["t"] = (key, { defaultValue, ...params } = {}) =>
    key.endsWith("unheard_of") ? String(defaultValue) : [key, ...Object.values(params)].join(" ");
  expect(refusalText(refusal, { t, locale: "fr" })).toBe(text);
});
