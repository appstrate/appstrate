// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { branchEnd } from "../src/run-branch.ts";

/** Runs as text, oldest first: `a` hangs from none, `b<a` from `a`. */
const runs = (text: string) =>
  text.split(" ").map((word) => {
    const [id, parentId = null] = word.split("<") as [string, string?];
    return { id, parentId };
  });

const CASES: [name: string, runs: string, id: string, end: string][] = [
  ["a run nothing hangs from", "a b", "a", "a"],
  ["the last of a chain", "a b<a c<b", "a", "c"],
  ["the older side of a fork, when it went on last", "a b<a c<a d<b", "a", "d"],
  ["the newer side of a fork, when it started last", "a b<a c<b d<a", "a", "d"],
  ["a fork under a fork", "a b<a c<a d<b e<b f<d", "a", "f"],
  ["nothing beside the run named", "a b<a c<a d<b", "c", "c"],
  ["nothing under a run that is not listed", "a b<x c<b", "a", "a"],
];

describe("branchEnd", () => {
  for (const [name, listed, id, end] of CASES) {
    it(`gives ${name}`, () => {
      expect(branchEnd(runs(listed), id)).toBe(end);
    });
  }

  it("goes on through the runs it may not end on", () => {
    const end = (text: string) => branchEnd(runs(text), "a", ({ id }) => !id.startsWith("x"));
    expect(end("a b<a x<b c<x")).toBe("c");
    expect(end("a b<a x<b x2<x")).toBe("b");
    expect(end("a x<a")).toBe("a");
  });
});
