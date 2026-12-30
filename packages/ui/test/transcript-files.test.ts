// SPDX-License-Identifier: Apache-2.0

/** The file a text names: by its whole name, or by its id. */

import { describe, expect, it } from "bun:test";
import { transcriptFilesOf } from "../src/transcript/transcript-files.ts";

const NEW = { id: "file_report_new", name: "report.md", spaceId: "spc_b" };
const OLD = { id: "file_report_old", name: "report.md", spaceId: "spc_a" };
const NOTES = { id: "file_notes_001", name: "mes notes.md", spaceId: "spc_a" };

describe("transcriptFilesOf", () => {
  const files = transcriptFilesOf([NEW, NOTES, OLD], () => {});

  it("finds a file by its whole name, trimmed, the most recent of that name", () => {
    expect(files.named("report.md")).toBe(NEW);
    expect(files.named("  mes notes.md ")).toBe(NOTES);
    expect(files.byId(OLD.id)).toBe(OLD);
  });

  it("finds a name written in the other Unicode form, both ways", () => {
    const [nfc, nfd] = ["r\u00e9sum\u00e9.md", "re\u0301sume\u0301.md"];
    for (const [stored, written] of [
      [nfd, nfc],
      [nfc, nfd],
    ] as const) {
      const file = { id: "file_accents1", name: stored };
      expect(transcriptFilesOf([file], () => {}).named(written)).toBe(file);
    }
  });

  it("finds a file stored with spaces around its name", () => {
    const file = { id: "file_spaces_01", name: " devis.pdf " };
    expect(transcriptFilesOf([file], () => {}).named("devis.pdf")).toBe(file);
  });

  it("finds none for a path, a part of a name, another case or nothing", () => {
    for (const text of ["/workspace/report.md", "src/report.md", "report", "Report.md", " "]) {
      expect(files.named(text)).toBeUndefined();
    }
    expect(
      transcriptFilesOf([{ id: "file_unnamed1", name: "" }], () => {}).named(" "),
    ).toBeUndefined();
  });
});
