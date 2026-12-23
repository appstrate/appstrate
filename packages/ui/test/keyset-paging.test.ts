// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { readAllPages } from "../src/keyset-paging.ts";

/** Reads `pages` in turn; returns what was read and after which row each page was asked. */
async function readPages(pages: { data: { id: string }[]; hasMore: boolean }[]) {
  const asked: (string | undefined)[] = [];
  const rows = await readAllPages(async (startingAfter) => {
    asked.push(startingAfter);
    return pages[asked.length - 1]!;
  });
  return { ids: rows.map((row) => row.id), asked };
}

describe("readAllPages", () => {
  it("asks each page after the last row of the one before, until none follows", async () => {
    const read = await readPages([
      { data: [{ id: "a" }, { id: "b" }], hasMore: true },
      { data: [{ id: "c" }], hasMore: false },
    ]);
    expect(read).toEqual({ ids: ["a", "b", "c"], asked: [undefined, "b"] });
  });

  it("stops at an empty page that says more follow", async () => {
    expect(await readPages([{ data: [], hasMore: true }])).toEqual({ ids: [], asked: [undefined] });
  });
});
