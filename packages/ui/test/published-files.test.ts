// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { publishedFileCount, publishedFilesWatcher } from "../src/transcript/published-files.ts";

const published = (id: string, name: string): PublicTranscriptEntry => ({
  id,
  turn_id: "trn_1",
  kind: "step",
  type: "file_published",
  level: "info",
  data: { file_id: `fil_${id}`, uri: `file://${name}`, name, mime: "text/plain", size: 1 },
});

describe("published files", () => {
  it("counts the files the run published", () => {
    const text: PublicTranscriptEntry = {
      id: "3",
      turn_id: "trn_1",
      kind: "message",
      role: "assistant",
      parts: [{ type: "text", content: "done" }],
    };
    expect(publishedFileCount([published("1", "a.md"), text, published("2", "b.md")])).toBe(2);
  });

  it("calls a growth news, never the count the reader started from", () => {
    const grew = publishedFilesWatcher();
    expect(grew(2)).toBe(false);
    expect(grew(2)).toBe(false);
    expect(grew(3)).toBe(true);
    expect(grew(3)).toBe(false);
    expect(grew(5)).toBe(true);
  });

  it("calls the first count news for a reader that read no file list with it", () => {
    const grew = publishedFilesWatcher(true);
    expect(grew(1)).toBe(true);
    expect(grew(1)).toBe(false);
    expect(grew(2)).toBe(true);
    const empty = publishedFilesWatcher(true);
    expect(empty(0)).toBe(false);
    expect(empty(1)).toBe(true);
  });
});
